/**
 * Putting a kept text back into its file (`../snapshots/kept-texts.ts`), for the command line: a
 * person's decision, or an agent's on their quoted instruction, like an accept. The text it
 * replaces is kept first, so putting that one back undoes it. The desktop app puts one back through
 * its own open documents, which know what is not saved yet.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { type EventActor, LockError, transact } from '../events/index.js';
import { assertNameIsFree } from '../events/naming.js';
import { findKeptText } from '../pdf/give-back.js';
import { assertMayDecide, checkRevisionsAgainstDisk } from '../revisions/index.js';
import { assertWholeFileFits } from '../revisions/letters.js';
import { keepFileText } from '../snapshots/checkpoints.js';
import { type KeptText, keptTextName, listKeptTexts } from '../snapshots/kept-texts.js';
import { keepBeforeReplacing } from './replaced-files.js';
import { sha256 } from '../util/hash.js';
import { NotUtf8Error, decodePaperText, encodePaperText } from '../util/paper-text.js';
import {
  BUSY,
  TransactionError,
  carryThroughPutBack,
  changePaperFile,
  checkUnsavedBuffers,
  journalPath,
  noteLeftBehind,
  whyLocked,
  withAcceptLock,
} from './index.js';

export interface KeptTextPutBack {
  /** The file that has the text now, project-relative. */
  file: string;
  putBack: KeptText;
  /** The text it replaced: put this one back to undo it. */
  replaced: KeptText;
}

/** Nobody decides that what waits follows its words. */
const PALIMTEX: EventActor = { kind: 'system', name: 'palimtex' };

const refused = (code: string, why: string) =>
  new TransactionError(code, `${why} Nothing was changed.`);

/** Windows line ends in most lines, plain ones, or none to go by. */
function lineEndOf(text: string): '\r\n' | '\n' | undefined {
  const all = text.split('\n').length - 1;
  if (all === 0) return undefined;
  return (text.split('\r\n').length - 1) * 2 > all ? '\r\n' : '\n';
}

/** What keeps a file from being changed just now. */
function assertFree(root: string, file: string): void {
  if (fs.existsSync(journalPath(root))) {
    throw refused(
      'INCOMPLETE_TRANSACTION',
      'An earlier accept was cut off before it finished. Run “palimtex recover” in a terminal first, then put the text back.',
    );
  }
  if (checkUnsavedBuffers(root, [file]).blocked) {
    throw refused(
      'BLOCKED_UNSAVED_BUFFER',
      `${file} has changes in an open editor that are not saved yet. Save it there, then put the text back. ${noteLeftBehind('it')}`,
    );
  }
  const locked = whyLocked(root, file);
  if (locked) throw refused('FILE_LOCKED', `${locked}, then put the text back.`);
}

/** The file's bytes now, and with the kept text in it: its byte-order mark and line ends stay. */
function plan(root: string, kept: KeptText, bytes: Buffer): { before: Buffer; after: Buffer } {
  const { file } = kept;
  let before: Buffer;
  try {
    before = fs.readFileSync(path.join(root, file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    throw refused(
      'FILE_NOT_THERE',
      `There is no ${file} in the paper now. To use the text, print it and make the file again.`,
    );
  }
  // A picture, or another file as a whole, goes back as it was: nothing in it is read.
  if (kept.from === 'replaced-file') {
    if (bytes.equals(before)) {
      throw refused('KEPT_TEXT_ALREADY_THERE', `${file} is that very file already.`);
    }
    return { before, after: bytes };
  }
  const now = decodePaperText(before);
  if (!now.exact) throw new NotUtf8Error([file]);
  const text = decodePaperText(bytes);
  if (!text.exact) {
    throw refused(
      'KEPT_TEXT_NOT_UTF8',
      `The kept text of ${file} was not saved as UTF-8, the form PalimTeX writes, so its accented letters cannot be put back as they were.`,
    );
  }
  const lineEnd = lineEndOf(now.text);
  const inFile =
    lineEnd && lineEndOf(text.text) !== lineEnd
      ? text.text.replace(/\r\n|\n/g, lineEnd)
      : text.text;
  const after = encodePaperText(inFile, now.marked);
  if (after.equals(before)) {
    throw refused('KEPT_TEXT_ALREADY_THERE', `${file} has this text already.`);
  }
  // The file itself had this one, whatever is in it.
  if (kept.from !== 'replaced') assertWholeFileFits(root, { file, before, after });
  return { before, after };
}

/** Put a kept text back into its file, by its checkpoint's ID or exact name. */
export async function putKeptTextBack(
  root: string,
  actor: EventActor,
  idOrName: string,
  options: { now?: Date } = {},
): Promise<KeptTextPutBack> {
  const absRoot = path.resolve(root);
  assertMayDecide(absRoot, actor, 'put-back');
  // Before a text is stored for an entry that could not be written.
  assertNameIsFree(absRoot, actor);
  const { bytes, ...kept } = findKeptText(absRoot, PALIMTEX, idOrName);
  const { file } = kept;
  assertFree(absRoot, file);
  const { before, after } = plan(absRoot, kept, bytes);
  const now = options.now ?? new Date();
  const isWhole = kept.from === 'replaced-file';
  const replaced = isWhole
    ? keepBeforeReplacing(absRoot, actor, file)
    : await keepFileText(absRoot, actor, {
        file: path.join(absRoot, file),
        data: before,
        name: keptTextName(file, 'replaced', now),
        note: `Put in its place: ${kept.name}`,
        now,
      });
  if (!replaced) {
    throw refused(
      'FILE_IN_NO_DOCUMENT',
      `No document of the paper reads ${file} any more, so the text it has now could not be kept first. To use the kept text, print it and copy what you need.`,
    );
  }
  try {
    withAcceptLock(absRoot, () => {
      assertFree(absRoot, file);
      changePaperFile(absRoot, file, after, sha256(before));
    });
  } catch (error) {
    if (error instanceof LockError) throw new LockError(BUSY);
    if (error instanceof TransactionError && !error.message.endsWith('Nothing was changed.')) {
      throw new TransactionError(error.code, `${error.message} The text was not put back.`);
    }
    throw error;
  }
  try {
    // What waits on the file goes along exactly; then what fits now that did not before.
    if (!isWhole) {
      const [was, is] = [before, after].map((data) => decodePaperText(data).text) as [
        string,
        string,
      ];
      transact(absRoot, PALIMTEX, (state) => carryThroughPutBack(absRoot, state, file, was, is));
    }
    checkRevisionsAgainstDisk(absRoot, { relPaths: [file], actor: PALIMTEX });
  } catch {
    // The text is back all the same; the next look at the suggestions compares them.
  }
  return {
    file,
    putBack: kept,
    replaced: listKeptTexts(absRoot, { file }).find(({ id }) => id === replaced.checkpointId)!,
  };
}
