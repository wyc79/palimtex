/**
 * What keeps suggestions from being accepted that their words do not show: the files they would
 * write, as those are now. An accept refuses for each of these, all or nothing; Accept all asks
 * here first and leaves those out (KF D163). Nothing is written or kept.
 */
import * as fs from 'node:fs';
import { hasLostLines } from '../events/damaged-lines.js';
import type { EventLogRead, ProjectedState } from '../events/index.js';
import type { AssetOp, Revision } from '../revisions/types.js';
import { fromProjectRel, toPosix } from '../util/paths.js';
import { type Contents, assertCanBeKept, contentsOf, placeOf, whyLocked } from './index.js';
import { filesChangedSince, goesOver, isToBeKept, mayReplace } from './replaced-files.js';

/** A file suggested as a whole, or a change of a file's text. */
interface Write {
  revision: Revision;
  whole?: { isNew: boolean; sha256: string; over: ReadonlySet<string> | undefined };
}

const isPut = ({ kind }: AssetOp): boolean => kind !== 'reference_existing';

/** Whether two that write one file cannot both go in; two changes of its text are not looked at. */
function areBeside({ whole: one }: Write, { whole: other }: Write): boolean {
  if (!one || !other) return one !== other;
  return (one.isNew && other.isNew) || (!goesOver(one, other) && !goesOver(other, one));
}

/** `find`, asked once for each path. */
function once<T>(find: (relPath: string) => T): (relPath: string) => T {
  const found = new Map<string, T>();
  return (relPath) => {
    if (!found.has(relPath)) found.set(relPath, find(relPath));
    return found.get(relPath)!;
  };
}

/** A paper's files as they are now, by its history (`log`, `state`); each is looked at once. */
export class FilesNow {
  private readonly isUnsure: boolean;

  constructor(
    private readonly root: string,
    log: Pick<EventLogRead, 'files'>,
    private readonly state: ProjectedState,
  ) {
    this.isUnsure = hasLostLines(log.files);
  }

  private readonly placeOf = once((relPath) => placeOf(this.root, relPath));
  private readonly contentsNow = once((relPath): Contents => contentsOf(this.placeOf(relPath)));
  private readonly isLocked = once((relPath) => whyLocked(this.root, relPath) !== undefined);
  private readonly canBeKept = once((relPath) => {
    try {
      assertCanBeKept(this.root, relPath);
      return true;
    } catch {
      return false;
    }
  });

  /** The files one would replace that are others now than when it was suggested (KF D158). */
  changedSince(revision: Revision): string[] {
    return filesChangedSince(this.state, [revision], this.contentsNow);
  }

  /** Those it writes that nobody may write in (KF D157). */
  locked({ sourceOps, assetOps }: Revision): string[] {
    const written = [
      ...sourceOps.map((op) => op.relPath),
      ...assetOps.filter(isPut).map((op) => op.targetRelPath),
    ];
    return [...new Set(written.map(toPosix))].filter(this.isLocked);
  }

  /** Those that would have to be kept before it replaces them, and cannot be (KF D158). */
  notToBeKept({ assetOps }: Revision): string[] {
    const isIt = (op: AssetOp) =>
      isToBeKept(this.state, op, this.contentsNow(toPosix(op.targetRelPath)), {
        isUnsure: this.isUnsure,
      });
    return assetOps
      .filter((op) => op.kind === 'replace_asset' && isIt(op))
      .map((op) => toPosix(op.targetRelPath))
      .filter((relPath) => !this.canBeKept(relPath));
  }

  /**
   * Of these, those for whose file another has one of its own too, or a change of its text; each
   * with that file. Not where one was made from the other.
   */
  besideAnother(revisions: readonly Revision[]): Map<Revision, string> {
    const byPlace = new Map<string, { relPath: string; writes: Write[] }>();
    for (const revision of revisions) {
      for (const op of revision.assetOps.filter(isPut)) {
        const relPath = toPosix(op.targetRelPath);
        const place = this.placeOf(relPath);
        if (!byPlace.has(place)) byPlace.set(place, { relPath, writes: [] });
        const over = mayReplace(this.state, op);
        const whole = { isNew: op.kind === 'import_new', sha256: op.sha256, over };
        byPlace.get(place)!.writes.push({ revision, whole });
      }
    }
    const found = new Map<Revision, string>();
    if (byPlace.size === 0) return found;
    for (const revision of revisions) {
      for (const relPath of new Set(revision.sourceOps.map((op) => toPosix(op.relPath)))) {
        byPlace.get(this.placeOf(relPath))?.writes.push({ revision });
      }
    }
    for (const { relPath, writes } of byPlace.values()) {
      for (const write of writes) {
        const isIt = (other: Write) => other.revision !== write.revision && areBeside(write, other);
        if (writes.some(isIt)) found.set(write.revision, relPath);
      }
    }
    return found;
  }

  /**
   * Of files with these texts, by their names, those that would get two texts, as one name is a
   * link to the other: the name whose text goes in, the file's own if it is there, and the others.
   */
  underTwoNames(texts: ReadonlyMap<string, string>): Array<{ name: string; others: string[] }> {
    const byPlace = new Map<string, string[]>();
    for (const relPath of texts.keys()) {
      const place = this.placeOf(relPath);
      byPlace.set(place, [...(byPlace.get(place) ?? []), relPath]);
    }
    const realRoot = fs.realpathSync(this.root);
    return [...byPlace].flatMap(([place, names]) => {
      if (new Set(names.map((relPath) => texts.get(relPath))).size < 2) return [];
      const own = names.find((relPath) => fromProjectRel(realRoot, relPath) === place);
      const name = own ?? names[0]!;
      return [{ name, others: names.filter((relPath) => relPath !== name) }];
    });
  }
}
