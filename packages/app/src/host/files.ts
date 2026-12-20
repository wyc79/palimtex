/**
 * The opened folder's files, for the left side, Go to File and the built-in agent. The folder can
 * be a repository with any amount of data in it (KF D80): when there is more than a list can
 * hold, the folders with the most files are cut short, never the paper's files or the scripts.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ProjectFilesDto } from '../shared/protocol.js';
import { fileKind } from '../shared/project-files.js';

/** Files and folders no list names. */
export const HIDDEN: ReadonlySet<string> = new Set([
  '.git',
  '.DS_Store',
  'node_modules',
  '.vscode-test',
  '__pycache__',
  'Thumbs.db',
]);

const MAX_DEPTH = 12;

/** Every file under a folder, as relative paths in order, folders first; at most about `limit`. */
export async function findFiles(root: string, limit = 20_000): Promise<ProjectFilesDto> {
  const folders: { dir: string; files: string[] }[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    const entries = await fs.promises
      .readdir(path.join(root, dir), { withFileTypes: true })
      .catch(() => []);
    // A Python environment: thousands of other people's scripts.
    if (entries.some((entry) => entry.name === 'pyvenv.cfg')) return;
    const shown = entries
      .filter((entry) => !HIDDEN.has(entry.name) && !entry.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    if (depth < MAX_DEPTH) {
      for (const entry of shown) {
        if (entry.isDirectory()) await walk(path.join(dir, entry.name), depth + 1);
      }
    }
    const files = shown.filter((entry) => !entry.isDirectory()).map((entry) => entry.name);
    if (files.length > 0) folders.push({ dir, files });
  };
  await walk('', 0);

  const share = largestShare(
    folders.map(({ files }) => files.length),
    limit,
  );
  const found: ProjectFilesDto = { files: [], left: {} };
  for (const { dir, files } of folders) {
    const kept = files.filter((file, index) => index < share || isOurs(file));
    found.files.push(...kept.map((file) => path.join(dir, file)));
    if (kept.length < files.length)
      found.left[dir.split(path.sep).join('/')] = files.length - kept.length;
  }
  return found;
}

const isOurs = (file: string) => {
  const kind = fileKind(file);
  return kind === 'paper' || kind === 'script';
};

/** How many files each folder may list so that all together are at most `limit`. */
function largestShare(counts: readonly number[], limit: number): number {
  let left = limit;
  const ascending = [...counts].sort((a, b) => a - b);
  for (const [index, count] of ascending.entries()) {
    const share = Math.floor(left / (ascending.length - index));
    if (count > share) return share;
    left -= count;
  }
  return Infinity;
}
