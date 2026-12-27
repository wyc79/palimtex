/**
 * A picture, or another whole file, that a suggestion puts in the place of the one in the paper:
 * whether that is still the file it was made to replace, and an earlier version kept of it where
 * nobody can tell (KF D158). Its text is not compared line by line, so nothing else would say that
 * somebody drew it anew meanwhile.
 */
import * as fs from 'node:fs';
import type { EventActor, ProjectedState } from '../events/index.js';
import type { AssetOp, Revision } from '../revisions/types.js';
import { keepWholeFile } from '../snapshots/checkpoints.js';
import { keptTextName, listKeptTexts, readKeptText } from '../snapshots/kept-texts.js';
import { listed } from '../util/format.js';
import { fromProjectRel, toPosix } from '../util/paths.js';

/** A file that was kept before another one took its place. */
export interface KeptFile {
  relPath: string;
  /** Its checkpoint, a kept text (`listKeptTexts`), and what that is called. */
  checkpointId: string;
  name: string;
}

/** A file suggested for the same place, and whether the paper has had it. */
interface Drawn {
  op: AssetOp;
  wasIn: boolean;
}

/**
 * What the session that made `op` had suggested for the same place before, the newest first. Only
 * a session goes on from a file that nobody accepted; any other suggestion is made from the paper.
 */
function drawnBefore({ batches, revisions }: ProjectedState, op: AssetOp): Drawn[] {
  const all = [...revisions.values()];
  const sessionOf = (rev?: Revision) => rev && batches.get(rev.batchId)?.provenance.sessionId;
  const isIt = ({ assetOpId }: AssetOp) => assetOpId === op.assetOpId;
  const session = sessionOf(all.find((rev) => rev.assetOps.some(isIt)));
  if (session === undefined) return [];
  // Once each: a suggestion whose words were edited is another one with the same file.
  const drawn = new Map<string, Drawn>();
  for (const rev of all) {
    if (sessionOf(rev) !== session) continue;
    for (const each of rev.assetOps) {
      if (toPosix(each.targetRelPath) !== toPosix(op.targetRelPath)) continue;
      const wasIn = rev.status === 'accepted' || drawn.get(each.assetOpId)?.wasIn === true;
      drawn.set(each.assetOpId, { op: each, wasIn });
    }
  }
  const inOrder = [...drawn.values()];
  const own = inOrder.findIndex((each) => isIt(each.op));
  return inOrder.slice(0, own).reverse();
}

/**
 * The files one of these may take the place of, by their hashes: the one it was made to replace,
 * and, where a session had suggested that one itself and nobody accepted it, the one that was to
 * be replaced by it (a session that draws a picture twice). Once it was accepted the paper had it,
 * and whoever put an older one back did so since. Undefined: made before PalimTeX noted it.
 */
export function mayReplace(state: ProjectedState, op: AssetOp): Set<string> | undefined {
  if (!op.replacesSha256) return undefined;
  let from = op.replacesSha256;
  const hashes = new Set<string>([op.sha256, from]);
  for (const { op: before, wasIn } of drawnBefore(state, op)) {
    if (before.sha256 !== from) continue;
    if (wasIn || !before.replacesSha256) break;
    from = before.replacesSha256;
    hashes.add(from);
  }
  return hashes;
}

/**
 * Whether the file there `now` is kept before a suggested one takes its place: it is not the one
 * that was to be replaced, or nobody can tell. `isUnsure`: a line of the history cannot be read, so
 * an earlier suggestion that seems to wait can have been accepted (KF D154); only the very file
 * this one was made for is certain then.
 */
export function isToBeKept(
  state: ProjectedState,
  op: AssetOp,
  now: string | null | undefined,
  { isUnsure }: { isUnsure: boolean },
): boolean {
  if (!now || now === op.sha256) return false;
  return isUnsure ? now !== op.replacesSha256 : !mayReplace(state, op)?.has(now);
}

/**
 * Whether a suggested file may take the place of another one suggested for it, as both are
 * accepted: it was made from that one, or is the same. `over`: what it may replace (`mayReplace`).
 */
export const goesOver = (
  { sha256, over }: { sha256: string; over: ReadonlySet<string> | undefined },
  other: { sha256: string },
): boolean => sha256 === other.sha256 || over?.has(other.sha256) === true;

/**
 * The files these suggestions would replace that are other ones now than when they were suggested,
 * project-relative. `hashOf` a file of the paper: null where there is none, undefined where that
 * cannot be told now.
 */
export function filesChangedSince(
  state: ProjectedState,
  revisions: Iterable<Revision>,
  hashOf: (relPath: string) => string | null | undefined,
): string[] {
  const changed = [...revisions].flatMap(({ assetOps }) =>
    assetOps.flatMap((op) => {
      const known = op.kind === 'replace_asset' ? mayReplace(state, op) : undefined;
      if (!known) return [];
      const relPath = toPosix(op.targetRelPath);
      const now = hashOf(relPath);
      return now && !known.has(now) ? [relPath] : [];
    }),
  );
  return [...new Set(changed)];
}

/** Why an accept leaves them alone, and what the person can do. */
export function describeChangedSince(relPaths: readonly string[]): string {
  const [changed, one] =
    relPaths.length === 1
      ? ['was changed after its replacement was suggested, so it was not replaced', 'the one']
      : ['were changed after their replacements were suggested, so none was replaced', 'those'];
  return `${listed(relPaths)} ${changed}. Nothing was changed. Look at both, then reject the suggestion, or accept it anyway: ${one} there now ${relPaths.length === 1 ? 'is' : 'are'} then kept as an earlier version of the paper.`;
}

/** Keep a file as it is now, before another takes its place; one kept already is not kept twice. */
export function keepBeforeReplacing(root: string, actor: EventActor, relPath: string): KeptFile {
  const file = fromProjectRel(root, relPath);
  const bytes = fs.readFileSync(file);
  const there = listKeptTexts(root, { file: relPath }).find(({ id }) => {
    try {
      return readKeptText(root, id).bytes.equals(bytes);
    } catch {
      return false; // Not on this computer yet.
    }
  });
  if (there) return { relPath, checkpointId: there.id, name: there.name };
  const now = new Date();
  const name = keptTextName(relPath, 'replaced-file', now);
  const kept = keepWholeFile(root, actor, { file, name, now });
  return { relPath, checkpointId: kept.checkpointId, name: kept.name };
}
