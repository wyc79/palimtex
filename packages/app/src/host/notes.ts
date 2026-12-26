/**
 * What the person adds to a paper by hand: a Markdown note under the name they type, copies of
 * notes from elsewhere (KF D76), an empty file of any kind (KF D83). Nothing that is there is
 * ever written over.
 */
import { constants, existsSync, promises as fs } from 'node:fs';
import * as path from 'node:path';
import {
  findProjectRoot,
  isContained,
  readProjectConfig,
  resolveInsideRoot,
  toPosix,
} from '@palimtex/core';
import { isMarkdown, isPicture, newFilePath, noteFileName, noteName } from '../shared/open-with.js';

/**
 * Where a paper's notes go: the folder Settings name (KF D134), there yet or not; else the `notes`
 * folder beside its main document, else the opened folder's, else beside the main document, which
 * can be deep in a repository (KF D80).
 */
export async function notesFolder(root: string, mainFolder = ''): Promise<string> {
  const chosen = chosenFolder(root, mainFolder);
  if (chosen !== undefined) return chosen;
  for (const folder of new Set([mainFolder, ''])) {
    const entries = await fs
      .readdir(path.join(root, folder), { withFileTypes: true })
      .catch(() => []);
    const own = entries.find((entry) => entry.isDirectory() && /^notes$/i.test(entry.name));
    if (own) return path.posix.join(folder, own.name);
  }
  return mainFolder;
}

/**
 * The folder for new notes in Settings, seen from the opened folder; none when it is not in it.
 * The paper can be set up in its own folder below the opened one, so it is looked for from there.
 */
function chosenFolder(root: string, mainFolder: string): string | undefined {
  const project = findProjectRoot(path.join(root, mainFolder)) ?? root;
  let notesDir: string | undefined;
  try {
    ({ notesDir } = readProjectConfig(project) ?? {});
  } catch {
    return undefined; // Settings say what is wrong with the file.
  }
  if (!notesDir) return undefined;
  const folder = path.join(project, notesDir);
  return isContained(root, folder) ? toPosix(path.relative(root, folder)) : undefined;
}

/**
 * Make a note headed by its name, and its folder when that is not there; its path in the paper.
 * `folder` is a folder of the paper.
 */
export async function createNote(root: string, typed: string, folder: string): Promise<string> {
  const file = noteFileName(typed);
  if (!file) throw new Error('Give the note a name.');
  const relPath = inFolder(root, folder, file);
  // Nor through a link: the folder is made when it is not there.
  resolveInsideRoot(root, path.dirname(relPath), notInPaper);
  await makeFolderOf(root, relPath);
  await writeNew(root, relPath, `# ${noteName(typed)}\n\n`);
  return relPath;
}

/** Make an empty file, and the folders typed before its name; its path in the paper. */
export async function createFile(root: string, typed: string, folder: string): Promise<string> {
  const file = newFilePath(typed);
  if (!file) throw new Error('Give the file a name.');
  const relPath = inFolder(root, folder, file);
  const name = path.posix.basename(relPath);
  if (isPicture(name) || /\.pdf$/i.test(name)) {
    throw new Error(
      `“${name}” cannot start empty: make it in an app that draws, then put it in this folder.`,
    );
  }
  await makeFolderOf(root, relPath);
  await writeNew(root, relPath, '');
  return relPath;
}

/** The folders a new file goes in, made when they are not there; never PalimTeX's own. */
async function makeFolderOf(root: string, relPath: string): Promise<void> {
  const folders = path.posix.dirname(relPath).split('/');
  for (const [index, part] of folders.entries()) {
    const records = path.join(root, ...folders.slice(0, index + 1));
    if (part.toLowerCase() === 'palimtex' && existsSync(path.join(records, 'config.json')))
      throw new Error(`The “${part}” folder holds PalimTeX’s records. Choose another folder.`);
  }
  // What cannot be made is said when the file cannot be written.
  await fs
    .mkdir(path.dirname(path.join(root, relPath)), { recursive: true })
    .catch(() => undefined);
}

/** Write a file that is not there yet. */
async function writeNew(root: string, relPath: string, text: string): Promise<void> {
  const { dir, base } = path.posix.parse(relPath);
  const place = dir ? `“${dir}”` : 'the paper’s folder';
  try {
    await fs.writeFile(path.join(root, relPath), text, { flag: 'wx' });
  } catch (error) {
    throw (error as NodeJS.ErrnoException).code === 'EEXIST'
      ? new Error(`There is already a “${base}” in ${place}. Choose another name.`)
      : new Error(`“${base}” could not be made in ${place}.`);
  }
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
  await makeFolderOf(root, inFolder(root, folder, `${name}${ext}`));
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

const notInPaper = () => new Error('That folder is not in this paper.');

/** A file in a folder of the paper, never outside it. */
function inFolder(root: string, folder: string, file: string): string {
  const relPath = path.join(folder, file);
  if (relPath.startsWith('..') || path.isAbsolute(relPath)) throw notInPaper();
  return relPath.split(path.sep).join('/');
}
