/** macOS and Linux: the login shell's environment, its shell, and the usual install folders. */
import { execFile, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { macAppsFor, openInMacApp, startWith } from './apps.js';
import type { PlatformServices } from './index.js';

const run = promisify(execFile);

const START = '__PALIMTEX_ENV_START__';
const END = '__PALIMTEX_ENV_END__';

/** Parse `env -0` output found between the start and end markers (what the shell prints too). */
export function parseEnvOutput(output: string): NodeJS.ProcessEnv | undefined {
  const start = output.indexOf(START);
  const end = output.indexOf(END, start + START.length);
  if (start < 0 || end < 0) return undefined;
  const env: NodeJS.ProcessEnv = {};
  for (const entry of output.slice(start + START.length, end).split('\0')) {
    const eq = entry.indexOf('=');
    if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
  }
  return env;
}

/** Run the login shell once and read its environment; undefined if it fails or takes too long. */
function readLoginShellEnv(
  shell: string,
  base: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<NodeJS.ProcessEnv | undefined> {
  return new Promise((resolve) => {
    let output = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        shell,
        ['-ilc', `printf '%s' '${START}'; command env -0; printf '%s' '${END}'`],
        {
          env: { ...base, PALIMTEX_RESOLVING_ENVIRONMENT: '1' },
          stdio: ['ignore', 'pipe', 'ignore'],
          detached: true,
        },
      );
    } catch {
      resolve(undefined);
      return;
    }
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // already gone
      }
      resolve(undefined);
    }, timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      output += chunk;
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve(undefined);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve(parseEnvOutput(output));
    });
  });
}

export function posixPlatform(id: NodeJS.Platform): PlatformServices {
  return {
    id,
    ...(id === 'darwin'
      ? { signInStoreHint: 'If macOS asks about the Keychain, choose Always Allow.' }
      : {}),
    microphone:
      id === 'darwin'
        ? {
            async mayUse(system) {
              const status = system.getMediaAccessStatus('microphone');
              return status === 'not-determined'
                ? system.askForMediaAccess('microphone')
                : status === 'granted';
            },
            allowIn: 'System Settings > Privacy & Security > Microphone',
            settingsUrl:
              'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone',
          }
        : { mayUse: () => Promise.resolve(true), allowIn: 'your system’s settings' },
    // macOS has it; a Linux system may.
    wordList: '/usr/share/dict/words',
    async resolveShellEnv(base) {
      // Started from a terminal (`npm run start:app`): its environment is already the shell's.
      if (base.TERM && base.PATH?.includes('/usr/local/bin')) return base;
      const shell = base.SHELL || (id === 'darwin' ? '/bin/zsh' : '/bin/sh');
      const resolved = await readLoginShellEnv(shell, base, 10_000);
      if (!resolved) return base;
      // Keep what Electron set for this process; take PATH and the rest from the shell.
      const merged: NodeJS.ProcessEnv = { ...resolved, ...pickElectronVars(base) };
      delete merged.PALIMTEX_RESOLVING_ENVIRONMENT;
      return merged;
    },
    defaultShell(env) {
      const file = env.SHELL || (id === 'darwin' ? '/bin/zsh' : '/bin/bash');
      return { file, args: id === 'darwin' ? ['-l'] : [] };
    },
    startCommand(command, where) {
      const shell = where.env.SHELL ?? '';
      // A group of its own, so that what it starts ends with it.
      return spawn(/\/(zsh|bash)$/.test(shell) ? shell : '/bin/sh', ['-c', command], {
        ...where,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true,
      });
    },
    endCommand({ pid }, atOnce) {
      const end = (signal: NodeJS.Signals) => {
        try {
          if (pid) process.kill(-pid, signal);
        } catch {
          // already gone
        }
      };
      if (atOnce) {
        end('SIGKILL');
        return;
      }
      end('SIGTERM');
      setTimeout(() => end('SIGKILL'), 2000).unref();
    },
    async copyWhole(from, to) {
      if (id !== 'darwin') return fs.promises.copyFile(from, to);
      // Node copies no tags and access lists on a Mac; the system's own `cp` does.
      await run('/bin/cp', ['-p', from, to], { timeout: 5000 });
      // A file dated before it was made was made then: how a Mac takes the day.
      const { birthtime } = await fs.promises.stat(from);
      await fs.promises.utimes(to, new Date(), birthtime);
    },
    replacesOpenFiles: true,
    extraPathEntries(env) {
      const home = env.HOME || os.homedir();
      const candidates = [
        '/Library/TeX/texbin',
        '/opt/homebrew/bin',
        '/usr/local/bin',
        path.join(home, '.local', 'bin'),
        path.join(home, '.claude', 'local'),
      ];
      return candidates.filter((dir) => {
        try {
          return fs.statSync(dir).isDirectory();
        } catch {
          return false;
        }
      });
    },
    texDownload:
      id === 'darwin'
        ? { name: 'MacTeX', url: 'https://tug.org/mactex/' }
        : { name: 'TeX Live', url: 'https://tug.org/texlive/' },
    titleBarOptions() {
      return id === 'darwin'
        ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 18, y: 19 } }
        : { titleBarStyle: 'default' };
    },
    appsFor: (file) => (id === 'darwin' ? macAppsFor(file) : Promise.resolve([])),
    openIn: (file, app) => (id === 'darwin' ? openInMacApp(file, app) : startWith(file, app)),
  };
}

function pickElectronVars(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (key.startsWith('ELECTRON_') || key.startsWith('PALIMTEX_')) kept[key] = value;
  }
  return kept;
}
