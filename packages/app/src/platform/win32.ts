/**
 * Windows: apps get the user's full PATH from the registry, so the environment is used as is;
 * MiKTeX and TeX Live folders are added when PATH lacks them. Not shipped yet (phase C), but
 * kept compiling and unit-tested so the Mac work stays Windows-ready.
 */
import { spawn, spawnSync } from 'node:child_process';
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

const systemFolder = (env: NodeJS.ProcessEnv) =>
  path.win32.join(env.SystemRoot || env.SYSTEMROOT || 'C:\\Windows', 'System32');
const powershell = (env: NodeJS.ProcessEnv) =>
  path.win32.join(systemFolder(env), 'WindowsPowerShell', 'v1.0', 'powershell.exe');

export const win32Platform: PlatformServices = {
  id: 'win32',
  microphone: {
    // Windows asks nobody: it has one switch for apps like this one.
    mayUse: (system) =>
      Promise.resolve(
        !['denied', 'restricted'].includes(system.getMediaAccessStatus('microphone')),
      ),
    allowIn: 'Settings > Privacy & security > Microphone',
    settingsUrl: 'ms-settings:privacy-microphone',
  },
  settingsPages: [],
  async resolveShellEnv(base) {
    return base;
  },
  defaultShell(env) {
    return { file: powershell(env), args: ['-NoLogo'] };
  },
  startCommand(command, where) {
    return spawn(
      powershell(where.env),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
      { ...where, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
  },
  endCommand({ pid }) {
    if (pid === undefined) return;
    spawnSync(
      path.win32.join(systemFolder(process.env), 'taskkill.exe'),
      ['/pid', String(pid), '/T', '/F'],
      { stdio: 'ignore', windowsHide: true },
    );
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
  replacesOpenFiles: false,
  copyWhole: (from, to) => fs.promises.copyFile(from, to),
  texDownload: { name: 'MiKTeX', url: 'https://miktex.org/download' },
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
