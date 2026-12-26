import * as path from 'node:path';
import { type EventActor, transact, withEventLock, withHistoryHeld } from '../events/index.js';
import { namesIn, noteHistory, rememberForCleanup } from '../events/memory.js';
import { DAY_FILE } from '../snapshots/daily.js';
import { newBundle, noteSaid, setAside, sizeOnDisk } from '../snapshots/held.js';
import { SNAPSHOTS_LOCK } from '../snapshots/index.js';
import { runFileSteps } from '../util/file-steps.js';
import { fromProjectRel, toPosix } from '../util/paths.js';
import { cleanupBasis } from './cleanup-checks.js';
import { type HeldLook, lookNow } from './give-back.js';
import { HeldError, requirePerson } from './held-error.js';
import type { UnreadDailyVersion } from './unused-versions.js';

/**
 * "Go by what is here": when a part of a paper's records is lost for good, a cleanup would hold
 * back for ever. A person can say that what is here is all there is. That covers what is missing
 * now, each part by its name (`CleanupBasis.gaps`, kept in palimtex/held/said/), and not what goes
 * missing later: entries of the history, PDFs no entry names (they stay where they are), days'
 * records that are gone or damaged, and what another copy of the history keeps, such as another git
 * branch. What only the missing part kept goes with the next cleanup, to the holding folder.
 */

/** A day's own file, damaged and not only closed to us now: it can be set aside. */
const isDamagedDay = ({ file, error }: UnreadDailyVersion) =>
  error === undefined && DAY_FILE.test(path.basename(file));

/** Whether a person can say so now: something is missing or damaged, and all of that has a name. */
export function mayGoAsItIs({ basis, use, unused }: HeldLook): boolean {
  const isHistory = unused.notChecked.some(({ what }) => what === 'history');
  if (!isHistory && use.goneDays.length + use.unreadDays.length === 0) return false;
  if (isHistory && basis.gaps === undefined) return false;
  return use.unreadDays.every(isDamagedDay);
}

/** Note that a person goes by what is here. Under the locks of the cleanup that follows. */
export function goAsItIs(root: string, actor: EventActor, now: string): void {
  requirePerson(actor, 'say to go by what is here');
  // An end that was cut off is put aside by this, and has a name then.
  withHistoryHeld(root, actor, () => undefined);
  const settle = () => {
    const gaps = new Set<string>();
    let basis = runFileSteps(cleanupBasis(root, Date.parse(now)));
    // With one kind of gap accepted another may show: PDFs that no entry names.
    while (basis.gaps?.some((name) => !gaps.has(name))) {
      for (const name of basis.gaps) gaps.add(name);
      basis = runFileSteps(cleanupBasis(root, Date.parse(now), { accepted: gaps }));
    }
    if (basis.held.some(({ what }) => what === 'history')) {
      throw new HeldError(
        'HISTORY_NOT_THERE',
        "The project's history could not be opened just now, or all of it is gone. Nothing was removed.",
      );
    }
    const { use } = lookNow(root, { now, accepted: gaps });
    const damaged = use.unreadDays
      .filter(isDamagedDay)
      .map(({ file }) => toPosix(path.relative(root, file)));
    if (damaged.length > 0) {
      const things = damaged.map((relPath) => {
        const bytes = sizeOnDisk(fromProjectRel(root, relPath));
        return { what: 'day', path: relPath, bytes, why: 'as_it_is' } as const;
      });
      const bundle = newBundle(root, things, actor, now);
      for (const relPath of damaged) setAside(root, bundle, relPath);
    }
    const days = [
      ...use.goneDays,
      ...damaged.map((relPath) => ({
        document: path.posix.basename(path.posix.dirname(relPath)),
        name: path.posix.basename(relPath, '.json'),
      })),
    ];
    noteSaid(root, actor, {
      said: 'as_it_is',
      gaps: [...gaps, ...days.map(({ document, name }) => `${document}/${name}.json`)],
    });
    rememberForCleanup(root, (memory) => {
      memory.histories = [];
      noteHistory(memory, basis.log.files, namesIn(basis.log.events));
      for (const { document, name } of days) {
        delete memory.days[document]?.[name];
        ((memory.removedDays ??= {})[document] ??= {})[name] = new Date().toISOString();
      }
    });
  };
  withEventLock(
    root,
    () => {
      transact(root, actor, () => {
        withEventLock(root, settle, { lockName: SNAPSHOTS_LOCK, timeoutMs: 30_000 });
        return [];
      });
    },
    { lockName: 'build-publish.lock', timeoutMs: 10_000 },
  );
}
