import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type PalimtexEvent,
  type ProjectedState,
  readEvents,
  readState,
} from '../events/index.js';
import { isDelegatedActor } from '../revisions/decisions.js';
import { ShownNames } from '../revisions/shown.js';
import { localClock } from '../util/format.js';
import { linePatch } from '../source/line-diff.js';
import { decodePaperText, readPaperText } from '../util/paper-text.js';
import { toPosix } from '../util/paths.js';
import { CheckpointError, type CheckpointRecord, findCheckpoint } from './checkpoints.js';
import { getSourceSnapshot, readSnapshotFile } from './index.js';

/**
 * Kept texts: a text of one file that the file did not get, or that made room for another one, each
 * kept as a checkpoint (`keepFileText`, `keptFile`). Here is how they are named, listed and read;
 * putting one back is `../transactions/put-back.ts`.
 */

/**
 * Whose text it is: typed here and not saved, another program's, the one put back over, or the two
 * of an accept that nobody could tell should be undone (`../transactions/left-standing.ts`). Or it
 * is no text to be read here but a file as a whole, a picture say, from before another one took its
 * place (`../transactions/replaced-files.ts`, KF D158).
 */
export type KeptTextFrom =
  'typed' | 'other-program' | 'replaced' | 'before-accept' | 'with-accept' | 'replaced-file';

/** After the file's name: whose text it is. Written into the kept text's name, and read from it. */
export const KEPT_TEXT_WORDS: Readonly<Record<KeptTextFrom, string>> = {
  typed: 'as typed here, not saved',
  'other-program': 'as another program wrote it',
  replaced: 'as it was before a kept text was put back',
  'before-accept': 'as it was before an accept',
  'with-accept': 'as it was after an accept',
  'replaced-file': 'as it was before another file took its place',
};

export interface KeptText {
  /** Its checkpoint. */
  id: string;
  /** As listed; a person may have renamed it. */
  name: string;
  /** The file it is a text of, project-relative. */
  file: string;
  /** Not known when nobody can tell any more (made by hand, say). */
  from?: KeptTextFrom;
  /**
   * Who kept it, by the name on screen: the person or agent that put another text in its place, or
   * whoever's computer PalimTeX kept it on by itself, when that was another one.
   */
  by?: string;
  /** Kept on another computer: “here” in its name is there. */
  isElsewhere?: true;
  keptAt: string;
  note?: string;
  /** The documents that list it. */
  documents: string[];
}

/** A checkpoint's name has a limit, and a file's name can be nearly as long. */
const NAME_LENGTH = 100;

/** A long name without its middle, cut between what the person sees as letters (an emoji is one). */
function shortened(name: string): string {
  if (name.length <= NAME_LENGTH) return name;
  const letters = Array.from(new Intl.Segmenter().segment(name), ({ segment }) => segment);
  let [start, end] = ['', ''];
  for (const letter of letters) {
    if (start.length + letter.length > NAME_LENGTH - 20) break;
    start += letter;
  }
  for (const letter of letters.reverse()) {
    if (end.length + letter.length > 19) break;
    end = letter + end;
  }
  return `${start}…${end}`;
}

/** What a kept text is called: its file, whose text it is, and when it was kept. */
export function keptTextName(file: string, from: KeptTextFrom, now: Date): string {
  const { date, hours, minutes } = localClock(now);
  const name = shortened(path.basename(file));
  return `${name} ${KEPT_TEXT_WORDS[from]}, ${date} ${hours}:${minutes}`;
}

/** Whose text a kept text's own name says it is. */
function fromOf(name: string): KeptTextFrom | undefined {
  // The last words of the name: a file can be called anything.
  const said = name.replace(/, \d{4}-\d{2}-\d{2} \d{2}:\d{2}(?: \(\d+\))?$/, '');
  if (said === name) return undefined;
  return (Object.keys(KEPT_TEXT_WORDS) as KeptTextFrom[]).find((from) =>
    said.endsWith(` ${KEPT_TEXT_WORDS[from]}`),
  );
}

/** How each checkpoint was made: what it was called then (a person can rename it since), by whom. */
function howMade(
  state: ProjectedState,
  events: readonly PalimtexEvent[],
): Map<string, { firstName: string } & Pick<KeptText, 'by' | 'isElsewhere'>> {
  const names = new ShownNames(state);
  const by = (actor: EventActor): string | undefined => {
    if (actor.kind === 'system') return names.elsewhere(actor)?.person;
    const who = names.who(actor);
    return isDelegatedActor(actor) ? `${who} on behalf of ${actor.onBehalfOf!.trim()}` : who;
  };
  return new Map(
    events.flatMap(({ type, payload, actor }) => {
      const made = type === 'checkpoint.created' && (payload.checkpoint as CheckpointRecord);
      if (!made) return [];
      const who = by(actor);
      const how = {
        firstName: String(made.name),
        ...(who ? { by: who } : {}),
        ...(names.elsewhere(actor) ? { isElsewhere: true as const } : {}),
      };
      return [[made.checkpointId, how] as const];
    }),
  );
}

/** `keptFile`: the checkpoint keeps a text of that file, and is not one of the whole paper. */
function keptTextOf(
  checkpoint: CheckpointRecord & { keptFile: string },
  made: ReturnType<typeof howMade>,
): KeptText {
  const { firstName = checkpoint.name, ...who } = made.get(checkpoint.checkpointId) ?? {};
  const from = fromOf(firstName);
  return {
    id: checkpoint.checkpointId,
    name: checkpoint.name,
    file: checkpoint.keptFile,
    ...(from ? { from } : {}),
    ...who,
    keptAt: checkpoint.createdAt,
    ...(checkpoint.note ? { note: checkpoint.note } : {}),
    documents: checkpoint.documents.map(({ rootTex }) => rootTex),
  };
}

const isKeptText = (it: CheckpointRecord): it is CheckpointRecord & { keptFile: string } =>
  it.keptFile !== undefined;

/** The texts kept with a paper, newest first; only those of `file` (project-relative) when given. */
export function listKeptTexts(root: string, options: { file?: string } = {}): KeptText[] {
  const log = readEvents(path.resolve(root));
  const state = readState(root, log);
  const made = howMade(state, log.events);
  const file = options.file && toPosix(path.normalize(options.file));
  return [...state.checkpoints.values()]
    .filter((checkpoint) => !checkpoint.deletedAt)
    .filter(isKeptText)
    .filter((checkpoint) => !file || checkpoint.keptFile === file)
    .map((checkpoint) => keptTextOf(checkpoint, made))
    .sort((a, b) => b.keptAt.localeCompare(a.keptAt) || b.id.localeCompare(a.id));
}

/** One kept text, by its checkpoint's ID or exact name, with the bytes the file had. */
export function readKeptText(root: string, idOrName: string): KeptText & { bytes: Buffer } {
  const absRoot = path.resolve(root);
  const log = readEvents(absRoot);
  const state = readState(absRoot, log);
  const checkpoint = findCheckpoint(state, idOrName);
  if (!checkpoint) {
    throw new CheckpointError('KEPT_TEXT_NOT_FOUND', `There is no kept text ${idOrName.trim()}.`);
  }
  if (!isKeptText(checkpoint)) {
    throw new CheckpointError(
      'NOT_A_KEPT_TEXT',
      `“${checkpoint.name}” is a checkpoint of the whole paper, not a kept text of one file.`,
    );
  }
  const kept = keptTextOf(checkpoint, howMade(state, log.events));
  for (const { rootTex, snapshotId } of checkpoint.documents) {
    // A version names its files as seen from one folder: its document's, or, with a picture from
    // outside that, the project's then (`keepWholeFile`), which can be merged into another since.
    // What the document itself is called there tells which.
    const named = getSourceSnapshot(absRoot, snapshotId)?.rootTex;
    if (!named || !rootTex.endsWith(named)) continue;
    const relPath = path.posix.relative(rootTex.slice(0, -named.length), kept.file);
    const bytes = readSnapshotFile(absRoot, snapshotId, relPath);
    if (bytes) return { ...kept, bytes };
  }
  throw new CheckpointError(
    'KEPT_TEXT_NOT_HERE',
    `The text of “${kept.name}” cannot be read here. It may still be on its way from another computer: try again once the folder palimtex/snapshots is all there.`,
  );
}

/**
 * What putting a kept text back would change in its file as it is now, as a unified diff (line ends
 * are no change); undefined when there is no such file. Text, so a bibliography's changes show too.
 */
export function keptTextDiff(
  root: string,
  { file, name, bytes }: KeptText & { bytes: Buffer },
): string | undefined {
  const absFile = path.join(path.resolve(root), file);
  if (!fs.existsSync(absFile)) return undefined;
  const [now, kept] = [readPaperText(absFile), decodePaperText(bytes).text].map((text) =>
    text.replaceAll('\r\n', '\n'),
  ) as [string, string];
  return linePatch(file, now, kept, ['as it is now', name]);
}
