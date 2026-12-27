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

/**
 * The files one of these may take the place of, by their hashes: the one it was made to replace,
 * and what that one was suggested for, when it is a suggested file itself (a session that draws a
 * picture twice). Undefined: made before PalimTeX noted it.
 */
export function mayReplace(state: ProjectedState, op: AssetOp): Set<string> | undefined {
  if (!op.replacesSha256) return undefined;
  const target = toPosix(op.targetRelPath);
  const others = [...state.revisions.values()]
    .flatMap((rev) => rev.assetOps)
    .filter((other) => toPosix(other.targetRelPath) === target);
  const hashes = new Set<string>([op.replacesSha256]);
  for (const hash of hashes) {
    for (const { sha256, replacesSha256 } of others) {
      if (sha256 === hash && replacesSha256) hashes.add(replacesSha256);
    }
  }
  // It is there already.
  return hashes.add(op.sha256);
}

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
