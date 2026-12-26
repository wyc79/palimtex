/** The computer this runs on: PalimTeX's own folder there, its number, and when it was started. */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { sha256 } from './hash.js';

/** Overrides the folder (tests, and anyone who wants it elsewhere). */
export const MACHINE_DIR_ENV = 'PALIMTEX_MACHINE_DIR';

/**
 * This computer's folder for PalimTeX: `~/Library/Application Support/PalimTeX` on macOS,
 * `%APPDATA%\PalimTeX` on Windows, `$XDG_DATA_HOME/palimtex` (else `~/.local/share/palimtex`)
 * elsewhere; `PALIMTEX_MACHINE_DIR` overrides it.
 */
export function machineDataDir(
  opts: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform; home?: string } = {},
): string {
  const env = opts.env ?? process.env;
  const override = env[MACHINE_DIR_ENV]?.trim();
  if (override) return path.resolve(override);
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? os.homedir();
  if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', 'PalimTeX');
  if (platform === 'win32') {
    const appData = env.APPDATA?.trim() || path.win32.join(home, 'AppData', 'Roaming');
    return path.win32.join(appData, 'PalimTeX');
  }
  const xdg = env.XDG_DATA_HOME?.trim();
  return path.join(
    xdg && path.isAbsolute(xdg) ? xdg : path.join(home, '.local', 'share'),
    'palimtex',
  );
}

/** A project's folder as the system names it, whichever way it was reached. */
export function realFolder(root: string): string {
  const folder = path.resolve(root);
  try {
    return fs.realpathSync(folder);
  } catch {
    return folder;
  }
}

/**
 * The file in this computer's folder that is about one project folder: `<kind>/<key><ending>`. A
 * copy of the project, the project moved, or another computer's in a synced folder has none of it.
 */
export function fileAboutFolder(root: string, kind: string, ending: string): string {
  return path.join(machineDataDir(), kind, `${sha256(realFolder(root)).slice(0, 24)}${ending}`);
}

/** By the folder they are kept in. */
const NUMBERS = new Map<string, string>();

/**
 * A number drawn at random for this computer when it is first asked for, and kept in its folder:
 * two computers can have one name. Undefined where none can be kept, as in an agent's sandbox.
 * It stays there: what goes into a folder that others can have says {@link computerName}.
 */
export function computerNumber(): string | undefined {
  try {
    const file = path.join(machineDataDir(), 'computer-number');
    const known = NUMBERS.get(file);
    if (known) return known;
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, randomUUID(), { flag: 'wx' });
    }
    const number = fs.readFileSync(file, 'utf8').trim();
    if (!/^[0-9a-f-]{36}$/.test(number)) return undefined;
    NUMBERS.set(file, number);
    return number;
  } catch {
    return undefined;
  }
}

/** What this computer is called wherever others can read it: in the history, a lock, a list. */
export function computerName(): string | undefined {
  const number = computerNumber();
  return number && sha256(number).slice(0, NAME_LENGTH);
}

const NAME_LENGTH = 12;
/** As long as it was in the lists of the holding folder before. */
const SHORT_NAME = /^[0-9a-f]{8}$/;

/**
 * Whether two such names are of one computer; one can be as it was written before 0.2 was
 * released: only the beginning, in the lists of the holding folder.
 */
export const isSameComputer = (a: string, b: string): boolean =>
  a === b || (SHORT_NAME.test(a) && b.startsWith(a)) || (SHORT_NAME.test(b) && a.startsWith(b));

/**
 * Whether what a file says of its computer is this one: also the number itself, as locks had it
 * before. Undefined where this computer has no number to compare.
 */
export function isThisComputer(said: string): boolean | undefined {
  const number = computerNumber();
  if (number === undefined) return undefined;
  return said === number || isSameComputer(said, computerName()!);
}

/** When this computer was started (ms); undefined where that may not be asked, as in a sandbox. */
export function computerStarted(): number | undefined {
  try {
    const started = Date.now() - os.uptime() * 1000;
    return Number.isFinite(started) ? started : undefined;
  } catch {
    return undefined;
  }
}
