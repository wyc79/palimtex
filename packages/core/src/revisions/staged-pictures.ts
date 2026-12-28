/**
 * The staged copies of the pictures that suggestions bring (`palimtex/staging/assets/`): removed
 * once no suggestion waits for them. While a line of the history cannot be read, one on it may:
 * then they stay where they are, and a note says which. They go with the first decision after the
 * line is back. A person who goes by what is here lets cleanups set PDFs and versions aside, which
 * can be put back; a picture could not be, so it stays then too.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { hasLostLines } from '../events/damaged-lines.js';
import { type EventLogRead, type ProjectedState, withEventLock } from '../events/index.js';
import { writeFileAtomicSync } from '../util/atomic-file.js';
import { stagedAssetPath, toPosix } from '../util/paths.js';
import { isActiveRevision } from './status.js';

const noteFile = (root: string) => path.join(root, 'palimtex', 'state', 'pictures-left.json');
const SCHEMA = 1;

/** The staged pictures left lying before; none where the note cannot be read. */
function picturesLeft(root: string): string[] {
  try {
    const note = JSON.parse(fs.readFileSync(noteFile(root), 'utf8')) as {
      schemaVersion?: number;
      pictures?: unknown[];
    };
    return note.schemaVersion === SCHEMA ? (note.pictures ?? []).map(String) : [];
  } catch {
    return [];
  }
}

/**
 * Remove staged pictures that a decided suggestion had, and those left before, but for what another
 * suggestion waits for. `log` and `state`: the history with that decision, which stands whatever
 * happens here: what cannot be removed or noted now stays, in nobody's way.
 */
export function removeStagedPictures(
  root: string,
  relPaths: readonly string[],
  log: Pick<EventLogRead, 'files'>,
  state: ProjectedState,
): void {
  const isNoted = fs.existsSync(noteFile(root));
  if (relPaths.length === 0 && !isNoted) return;
  const waitedFor = new Set(
    [...state.revisions.values()]
      .filter(isActiveRevision)
      .flatMap(({ assetOps }) =>
        assetOps.map((op) => op.stagedRelPath && toPosix(op.stagedRelPath)),
      ),
  );
  const isFree = (relPath: string) => !waitedFor.has(relPath);
  const free = relPaths.map(toPosix).filter(isFree);
  const remove = (pictures: readonly string[]) => {
    for (const relPath of pictures) {
      const file = stagedAssetPath(root, relPath);
      try {
        if (file) fs.rmSync(file, { force: true });
      } catch {
        // As above.
      }
    }
  };
  const isHeld = hasLostLines(log.files);
  if (!isHeld && !isNoted) return remove(free);
  try {
    withEventLock(root, () => {
      const pictures = [...new Set([...picturesLeft(root), ...free])];
      if (isHeld) {
        const note = { schemaVersion: SCHEMA, pictures };
        return writeFileAtomicSync(noteFile(root), `${JSON.stringify(note)}\n`);
      }
      remove(pictures.filter(isFree));
      fs.rmSync(noteFile(root), { force: true });
    });
  } catch {
    // As above.
  }
}
