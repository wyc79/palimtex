/**
 * Opening a file in another app (KF D61). macOS says which apps open it, as the Finder's Open
 * With lists them (asked through `osascript`, so no native module is needed); Windows asks the
 * person itself.
 */
import { execFile, spawn } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import type { InstalledApp } from '../shared/open-with.js';

/** The person's own choice in the Finder first, then the system's order. */
const LIST_APPS = `
ObjC.import('AppKit');
function run([file]) {
  const workspace = $.NSWorkspace.sharedWorkspace;
  const url = $.NSURL.fileURLWithPath(file);
  const first = workspace.URLForApplicationToOpenURL(url);
  const all = ObjC.unwrap(workspace.URLsForApplicationsToOpenURL(url)) || [];
  return JSON.stringify(
    (first.isNil() ? [] : [first]).concat(all).map((app) => ObjC.unwrap(app.path)),
  );
}`;

export async function macAppsFor(file: string): Promise<InstalledApp[]> {
  const listed = await run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', LIST_APPS, file]);
  return usableApps(JSON.parse(listed) as string[]);
}

export async function openInMacApp(file: string, app: string): Promise<void> {
  await run('/usr/bin/open', ['-a', app, file]);
}

/** Start a program with a file, apart from this app (it stays open when the app quits). */
export function startWith(file: string, program: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(program, [file], { detached: true, stdio: 'ignore' });
    child.on('error', reject);
    child.on('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

/** Windows' "How do you want to open this file?"; it takes the path as it is, without quotes. */
export async function askWindowsWhichApp(file: string): Promise<void> {
  await run('rundll32.exe', [`shell32.dll,OpenAs_RunDLL ${file}`], true);
}

/**
 * Of the apps listed, those a person would look for: in an Applications folder, not inside
 * another app, each name once, and not this app.
 */
export function usableApps(bundles: readonly string[], home = os.homedir()): InstalledApp[] {
  const folders = ['/Applications/', '/System/Applications/', `${home}/Applications/`];
  const named = new Map<string, InstalledApp>();
  for (const bundle of bundles) {
    const name = path.posix.basename(bundle, '.app');
    const wanted =
      name !== 'PalimTeX' &&
      !bundle.includes('.app/') &&
      folders.some((folder) => bundle.startsWith(folder));
    if (wanted && !named.has(name)) named.set(name, { id: bundle, name });
  }
  return [...named.values()];
}

function run(program: string, args: string[], verbatim = false): Promise<string> {
  const options = { timeout: 10_000, windowsVerbatimArguments: verbatim };
  return new Promise((resolve, reject) => {
    execFile(program, args, options, (error, stdout, stderr) => {
      if (error) reject(new Error(stderr.trim() || error.message));
      else resolve(stdout);
    });
  });
}
