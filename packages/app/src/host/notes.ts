/**
 * Markdown notes the person adds to a paper by hand (KF D76): a new one under the name they
 * type, or copies of files from elsewhere. Nothing that is there is ever written over.
 */
import { constants, promises as fs } from 'node:fs';
import * as path from 'node:path';
import { isMarkdown, noteFileName, noteName } from '../shared/open-with.js';

/**
 * Where a paper's notes go: the `notes` folder beside its main document, else the opened
 * folder's, else beside the main document, which can be deep in a repository (KF D80).
 */
export async function notesFolder(root: string, mainFolder = ''): Promise<string> {
  for (const folder of new Set([mainFolder, ''])) {
    const entries = await fs
      .readdir(path.join(root, folder), { withFileTypes: true })
      .catch(() => []);
    const own = entries.find((entry) => entry.isDirectory() && /^notes$/i.test(entry.name));
    if (own) return path.posix.join(folder, own.name);
  }
  return mainFolder;
}

/** Make a note headed by its name; its path in the folder. `folder` is a folder of the paper. */
export async function createNote(root: string, typed: string, folder: string): Promise<string> {
  const file = noteFileName(typed);
  if (!file) throw new Error('Give the note a name.');
  const relPath = inFolder(root, folder, file);
  const place = folder ? `“${folder}”` : 'the paper’s folder';
  try {
    await fs.writeFile(path.join(root, relPath), `# ${noteName(typed)}\n\n`, { flag: 'wx' });
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === 'EEXIST'
      ? new Error(`There is already a “${file}” in ${place}. Choose another name.`)
      : new Error(`“${file}” could not be made in ${place}.`);
  }
  return relPath;
}

/** Copy Markdown files into the paper; their paths in it. One that is in it already stays put. */
export async function addNotes(
  root: string,
  files: readonly string[],
  folder: string,
): Promise<string[]> {
  const added: string[] = [];
  for (const source of files) {
    if (!isMarkdown(source)) throw new Error(`“${path.basename(source)}” is not a Markdown file.`);
    const inside = path.relative(root, source);
    added.push(
      !inside.startsWith('..') && !path.isAbsolute(inside)
        ? inside.split(path.sep).join('/')
        : await copyIn(root, source, folder),
    );
  }
  return added;
}

/** `plan.md`, or `plan 2.md` where there is one. */
async function copyIn(root: string, source: string, folder: string): Promise<string> {
  const { name, ext } = path.parse(source);
  for (let count = 1; ; count++) {
    const relPath = inFolder(root, folder, `${name}${count === 1 ? '' : ` ${count}`}${ext}`);
    try {
      await fs.copyFile(source, path.join(root, relPath), constants.COPYFILE_EXCL);
      return relPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || count >= 99)
        throw new Error(`“${path.basename(source)}” could not be copied into the paper.`, {
          cause: error,
        });
    }
  }
}

/** A file in a folder of the paper, never outside it. */
function inFolder(root: string, folder: string, file: string): string {
  const relPath = path.join(folder, file);
  if (relPath.startsWith('..') || path.isAbsolute(relPath))
    throw new Error('That folder is not in this paper.');
  return relPath.split(path.sep).join('/');
}
