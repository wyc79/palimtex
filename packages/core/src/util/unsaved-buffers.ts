/** What editors note of the text they hold and have not saved, for programs that see files only. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { toPosix } from './paths.js';
import { hasEnded } from './program.js';

export interface UnsavedBufferCheckResult {
  blocked: boolean;
  dirtyPaths: string[];
}

/**
 * The project's files that `palimtex/state/editor-buffers.json` says are not saved. A note signed
 * by a program that has ended says nothing: only the desktop app signs its own, which holds no text
 * any more then. VS Code keeps unsaved text when it is quit, and brings it back.
 */
export function filesNotSaved(root: string): ReadonlySet<string> {
  const buffersFile = path.join(root, 'palimtex', 'state', 'editor-buffers.json');
  if (!fs.existsSync(buffersFile)) return new Set();
  let parsed: { buffers?: Record<string, { isDirty?: boolean }>; writtenBy?: unknown };
  try {
    parsed = JSON.parse(fs.readFileSync(buffersFile, 'utf8')) as typeof parsed;
  } catch {
    return new Set();
  }
  if (hasEnded(parsed.writtenBy)) return new Set();
  const noted = Object.entries(parsed.buffers ?? {});
  return new Set(noted.flatMap(([p, info]) => (info?.isDirty === true ? [toPosix(p)] : [])));
}

/** Which of these files are not saved, in name order. */
export function checkUnsavedBuffers(root: string, relPaths: string[]): UnsavedBufferCheckResult {
  const asked = new Set(relPaths.map((p) => toPosix(p)));
  const dirtyPaths = [...filesNotSaved(root)].filter((p) => asked.has(p)).sort();
  return { blocked: dirtyPaths.length > 0, dirtyPaths };
}
