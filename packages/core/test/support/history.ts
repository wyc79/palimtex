/**
 * For the tests of the event log: histories written one entry at a time by people whose clocks say
 * what a test wants, by today's writer or as 0.1 wrote them, and what 0.1 reads of one. The rules
 * of 0.1 are those of `packages/core/src/events/index.ts` at the tag `app-v0.1.2`.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { vi } from 'vitest';
import {
  type Comment,
  type EventActor,
  type EventDraft,
  type PalimtexEvent,
  type ProjectedState,
  type Revision,
  anchorSpan,
  computeEventHash,
  HistoryReader,
  historyReader,
  nextId,
  projectState,
  readEvents,
  readProjectConfig,
  shownNamesNow,
} from '@palimtex/core';
import { ownCodes } from '../../src/events/writer.js';
import { withoutComputer } from '../../src/events/names.js';
import { type IdKind, formatId, idKindOf, idNamePartOf, idNumberOf } from '../../src/events/ids.js';
import { given } from '../../src/events/twice.js';
import { readingOnce } from '../../src/util/reading-once.js';
import { MACHINE_DIR_ENV, fileAboutFolder } from '../../src/util/this-computer.js';

export const START = Date.parse('2026-06-01T10:00:00.000Z');
export const MINUTE = 60_000;
export const person = (name: string): EventActor => ({ kind: 'human', name });

/** How 0.1 kept a history: one file for all, or one for each person and program. */
export type HistoryMode = 'single' | 'per-user';

/** The name 0.1 gave the file of a person or program (`human-ann`). */
export const slugOf = ({ kind, name }: EventActor): string =>
  [kind, ...(name.toLowerCase().match(/[a-z0-9]+/g) ?? [])].join('-').slice(0, 38);

const historyDir = (root: string) => path.join(root, 'palimtex', 'history');

/** The history files of computers in a paper, the one with the latest entry last. */
export function filesOfComputers(root: string): string[] {
  const users = path.join(historyDir(root), 'users');
  const stepOf = (file: string) => linesOf(file).at(-1)?.step ?? 0;
  return fs
    .readdirSync(users)
    .filter((name) => /^w-[a-z0-9]+\.jsonl$/.test(name))
    .map((name) => path.join(users, name))
    .sort((a, b) => stepOf(a) - stepOf(b));
}

/** This computer's own history file in a paper that only it has written in. */
export function ownFile(root: string): string {
  const files = filesOfComputers(root);
  if (files.length !== 1) throw new Error(`Not one file of a computer: ${files.join(', ')}`);
  return files[0]!;
}

/** What somebody does at another computer, whose PalimTeX folder is `machineDir`. */
export function atComputer<T>(machineDir: string, act: () => T): T {
  const own = process.env[MACHINE_DIR_ENV];
  process.env[MACHINE_DIR_ENV] = machineDir;
  try {
    return act();
  } finally {
    process.env[MACHINE_DIR_ENV] = own;
  }
}

/**
 * What `act` does in a window that still goes by what it read before `change`, for whatever it
 * shows: the history (a drive that tells the old sizes and dates for a while) and the small files
 * that are read once for a list. What is decided has to go by the files as they are.
 */
export async function withHeldReading<T>(
  root: string,
  change: () => void,
  act: () => T | Promise<T>,
): Promise<T> {
  const held = historyReader(root).now();
  const readings = [
    vi.spyOn(HistoryReader.prototype, 'now').mockReturnValue(held),
    vi.spyOn(HistoryReader.prototype, 'later').mockResolvedValue(held),
  ];
  try {
    return await readingOnce(() => {
      readProjectConfig(root);
      ownCodes(root);
      shownNamesNow(root);
      change();
      return act();
    });
  } finally {
    for (const reading of readings) reading.mockRestore();
  }
}

/** The history as it is now; returned: puts it back, as going to a git branch does. */
export function historyNow(root: string): () => void {
  const dir = historyDir(root);
  const there = (fs.readdirSync(dir, { recursive: true }) as string[])
    .map((name) => path.join(dir, name))
    .map((at) => [at, fs.statSync(at).isFile() ? fs.readFileSync(at) : undefined] as const);
  return () => {
    fs.rmSync(dir, { recursive: true });
    for (const folder of [dir, ...there.flatMap(([at, data]) => (data ? [] : [at]))]) {
      fs.mkdirSync(folder, { recursive: true });
    }
    for (const [file, data] of there) if (data) fs.writeFileSync(file, data);
  };
}

/** The history file that a computer wrote in its copy of a paper, `dir` being the paper copied. */
export function fileOfTheOther(copy: string, dir: string): string {
  const [had, has] = [dir, copy].map((root) =>
    fs.existsSync(path.join(historyDir(root), 'users'))
      ? fs.readdirSync(path.join(historyDir(root), 'users'))
      : [],
  );
  const [name, ...more] = has!.filter((file) => !had!.includes(file));
  if (!name || more.length > 0) throw new Error(`Not one more: ${[name, ...more].join(', ')}`);
  return path.join(historyDir(copy), 'users', name);
}

/** What 0.1 put in the numbers a person gave, where each had a file (`C-ann-001`). */
const nameIn01 = ({ kind, name }: EventActor): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 12) || kind;

/** Every file and folder below `dir`, the deepest first. */
function under(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const at = path.join(dir, entry.name);
    return [...(entry.isDirectory() ? under(at) : []), at];
  });
}

/**
 * The paper as if 0.1 had made it: the same entries in its files and its form, everything under
 * the numbers it would have given (each kind counted for itself, with a person's name where each
 * has a file), and nothing that this version notes about whose a file is. Returns each number that
 * was, and the one it is now.
 */
export function asMadeBy01(root: string, mode: HistoryMode): (id: string) => string {
  const log = readEvents(root);
  const written = new Map(
    log.files.flatMap(({ entries }) => entries.map((entry) => [entry.hash, entry])),
  );
  const codes = new Set(log.files.map(({ name }) => /^users\/w-(.+)\.jsonl$/.exec(name)?.[1]));
  const isOfThisVersion = (id: string) => codes.has(idNamePartOf(id) ?? '');
  const counts = new Map<IdKind, number>();
  const now = new Map<string, string>();
  // What an older version gave stays, and is counted on from.
  for (const id of log.events.flatMap((event) => given(event))) {
    const kind = isOfThisVersion(id) ? undefined : idKindOf(id);
    if (kind) counts.set(kind, Math.max(counts.get(kind) ?? 0, idNumberOf(id)));
  }
  for (const event of log.events) {
    for (const id of given(event)) {
      const kind = idKindOf(id);
      if (!kind || !isOfThisVersion(id) || now.has(id)) continue;
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
      const name = mode === 'per-user' ? nameIn01(event.actor) : undefined;
      now.set(id, formatId(kind, counts.get(kind)!, name));
    }
  }
  // Each has a code in it, so it stands for nothing else wherever it is: in paths and sentences too.
  const any = new RegExp([...now.keys(), '(?!)'].join('|'), 'g');
  const renamed = (text: string) => text.replace(any, (id) => now.get(id)!);

  const lines = new Map<string, PalimtexEvent[]>();
  for (const { hash } of log.events) {
    const { type, at, actor, payload, origin } = written.get(hash)!;
    if (type.startsWith('writer.')) continue;
    const cleanActor = withoutComputer(actor);
    const streamId = mode === 'single' ? undefined : slugOf(cleanActor);
    const name = streamId ? `users/${streamId}.jsonl` : 'events.jsonl';
    const before = lines.get(name) ?? [];
    const seq = before.length + 1;
    const number = String(seq).padStart(6, '0');
    const entry = {
      ...{ schemaVersion: 2, seq },
      eventId: streamId ? `EVT-${streamId}-${number}` : `EVT-${number}`,
      ...(streamId ? { streamId } : {}),
      ...{ type, at, actor: cleanActor },
      payload: JSON.parse(renamed(JSON.stringify(payload))) as Record<string, unknown>,
      ...(origin ? { origin } : {}),
      prevHash: before.at(-1)?.hash ?? '',
    };
    if (before.length === 0) lines.set(name, before);
    before.push({ ...entry, hash: computeEventHash(entry) });
  }
  const store = path.join(root, 'palimtex');
  fs.rmSync(path.join(store, 'history'), { recursive: true, force: true });
  for (const dir of ['build', 'held', 'staging', 'state'].map((name) => path.join(store, name))) {
    for (const file of under(dir)) {
      if (/\.json$/.test(file)) fs.writeFileSync(file, renamed(fs.readFileSync(file, 'utf8')));
      const name = renamed(path.basename(file));
      if (name.startsWith('writer.')) fs.rmSync(file);
      else if (name !== path.basename(file))
        fs.renameSync(file, path.join(path.dirname(file), name));
    }
  }
  // The copies of what a cleanup notes, beside what it is about.
  for (const folder of ['build', 'snapshots']) {
    const copy = path.join(store, folder, '.cleanup-memory');
    if (fs.existsSync(copy)) fs.writeFileSync(copy, renamed(fs.readFileSync(copy, 'utf8')));
  }
  fs.mkdirSync(path.join(store, 'history', ...(mode === 'per-user' ? ['users'] : [])), {
    recursive: true,
  });
  for (const [name, entries] of lines) addAs01(root, name, entries);
  fs.rmSync(fileAboutFolder(root, 'writers', '.json'), { force: true });
  const config = path.join(store, 'config.json');
  const settings = JSON.parse(fs.readFileSync(config, 'utf8')) as Record<string, unknown>;
  fs.writeFileSync(config, `${JSON.stringify({ ...settings, historyMode: mode }, null, 2)}\n`);
  return (id) => now.get(id) ?? id;
}

const linesOf = (file: string): PalimtexEvent[] =>
  fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as PalimtexEvent);

/** Ways a line of a history file is no entry any more; its line end stays. */
export const LINE_DAMAGE = {
  cut: (line: string) => line.slice(0, Math.floor(line.length / 2)),
  garbled: (line: string) => `${line.slice(0, 40)}\u0000\u0007}{"${line.slice(48)}`,
  'as many zeros': (line: string) => '\0'.repeat(line.length),
  'of something else': () => '{"note":"not one of ours","seq":7}',
} satisfies Record<string, (line: string) => string>;

/** Damages a line of a history file, counted from 1, or from its end; returns it as it was. */
export function damageLine(
  file: string,
  number: number,
  how: keyof typeof LINE_DAMAGE = 'cut',
): string {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const index = number > 0 ? number - 1 : lines.length - 1 + number;
  const was = lines[index]!;
  lines[index] = LINE_DAMAGE[how](was);
  fs.writeFileSync(file, lines.join('\n'));
  return was;
}

/** What 0.1 reads: one entry of each number, all files' entries by their time. */
export function readAs01(root: string): PalimtexEvent[] {
  const shared = path.join(historyDir(root), 'events.jsonl');
  const users = path.join(historyDir(root), 'users');
  const files = fs.existsSync(users)
    ? fs
        .readdirSync(users)
        .filter((name) => name.endsWith('.jsonl'))
        .sort()
    : [];
  const all = fs.existsSync(shared) ? linesOf(shared) : [];
  if (files.length === 0) return all;
  const byNumber = new Map<string, PalimtexEvent>();
  for (const event of [...all, ...files.flatMap((name) => linesOf(path.join(users, name)))]) {
    if (!byNumber.has(event.eventId)) byNumber.set(event.eventId, event);
  }
  return [...byNumber.values()].sort(
    (a, b) =>
      a.at.localeCompare(b.at) ||
      (a.streamId ?? '').localeCompare(b.streamId ?? '') ||
      a.seq - b.seq ||
      a.eventId.localeCompare(b.eventId),
  );
}

/**
 * Adds entries as 0.1 did: after the last one it reads of that person, by time. `isInTurn`: after
 * the last one of their file, whatever the clock says, as a whole file has them.
 */
export function writeAs01(
  root: string,
  actor: EventActor,
  work: (state: ProjectedState) => EventDraft[],
  mode: HistoryMode,
  isInTurn = false,
): PalimtexEvent[] {
  const streamId = mode === 'per-user' ? slugOf(actor) : undefined;
  const events = isInTurn ? readEvents(root).events : readAs01(root);
  const state = projectState(events);
  if (streamId) state.idNamespace = actor.name.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const last = events.filter((event) => event.streamId === streamId).at(-1);
  let [seq, prevHash] = [last?.seq ?? 0, last?.hash ?? ''];
  const written = work(state).map(({ type, payload, at }) => {
    seq += 1;
    const number = String(seq).padStart(6, '0');
    const entry = {
      ...{
        schemaVersion: 2,
        seq,
        eventId: streamId ? `EVT-${streamId}-${number}` : `EVT-${number}`,
      },
      ...(streamId ? { streamId } : {}),
      ...{ type, at: at ?? new Date().toISOString(), actor, payload, prevHash },
    };
    const event: PalimtexEvent = { ...entry, hash: computeEventHash(entry) };
    prevHash = event.hash;
    return event;
  });
  addAs01(root, streamId ? `users/${streamId}.jsonl` : 'events.jsonl', written);
  return written;
}

/** Adds entries to a file of 0.1 and, where each person has one, to the readable copy beside it. */
function addAs01(root: string, name: string, entries: readonly PalimtexEvent[]): void {
  const file = path.join(historyDir(root), ...name.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, entries.map((event) => `${JSON.stringify(event)}\n`).join(''));
  if (name.startsWith('users/')) fs.appendFileSync(readableCopyOf(file), inWordsAs01(entries));
}

/** The copy for people that 0.1 kept beside each person's file (`human-ann.diff.md`). */
export const readableCopyOf = (file: string): string => file.replace(/\.jsonl$/, '.diff.md');

/** What 0.1 wrote there for its entries (`formatEventsAsDiffMarkdown`). */
function inWordsAs01(entries: readonly PalimtexEvent[]): string {
  return entries
    .map(({ at, type, actor, payload, eventId }) => {
      const { comment, revision } = payload as { comment?: Comment; revision?: Revision };
      const about =
        payload.commentId ??
        comment?.commentId ??
        payload.revisionId ??
        revision?.revisionId ??
        payload.roundId ??
        eventId;
      const lines = [`## ${at} · ${type} · ${actor.kind}:${actor.name} · ${String(about)}`];
      if (actor.onBehalfOf) {
        lines.push(`- On behalf of: ${actor.onBehalfOf}: "${actor.instruction ?? ''}"`);
      }
      if (type === 'comment.created' && comment?.anchor) {
        lines.push(`- File: \`${anchorSpan(comment.anchor).relPath ?? 'pdf_only'}\``);
        const { quote } = comment.anchor.historical;
        if (quote) lines.push(`- Quote: \`${quote.replace(/\r?\n/g, ' ')}\``);
        lines.push(`- Body: ${comment.body}`);
      } else if (type === 'comment.edited' || type === 'comment.reply_edited') {
        lines.push(`- Updated body: ${String(payload.body ?? '')}`);
      } else if (type === 'revision.proposed' && revision) {
        if (revision.explanation) lines.push(`- Explanation: ${revision.explanation}`);
        for (const { relPath, expectedOriginal, replacement } of revision.sourceOps ?? []) {
          const marked = (text: string, mark: string) =>
            text ? text.split(/\r?\n/).map((line) => `${mark} ${line}`) : [];
          lines.push('```diff', `--- ${relPath}`, `+++ ${relPath} (${revision.revisionId})`);
          lines.push(...marked(expectedOriginal, '-'), ...marked(replacement, '+'), '```');
        }
      } else if (payload.reason) lines.push(`- Reason: ${String(payload.reason)}`);
      return [...lines, ''].join('\n');
    })
    .join('\n');
}

/** An entry after the last one of its file; of the shared file with an empty `streamId`. */
export function entryAfter(
  before: PalimtexEvent | undefined,
  streamId: string,
  rest: Partial<PalimtexEvent>,
): PalimtexEvent {
  const seq = (before?.seq ?? 0) + 1;
  const entry = {
    ...{ schemaVersion: 2, seq, eventId: `EVT-${streamId}-${seq}`, type: 'noted' },
    ...(streamId ? { streamId } : {}),
    ...{ at: new Date(START).toISOString(), actor: person('Ann'), payload: {} },
    ...rest,
    prevHash: before?.hash ?? '',
  };
  return { ...entry, hash: computeEventHash(entry) };
}

/**
 * Takes in an inner PalimTeX folder as 0.1 did: each of its entries, one at a time and as it was
 * dated, after the latest one it reads of that person here. The numbers stay as they are.
 */
export function mergeAs01(outer: string, inner: string): void {
  for (const { type, at, actor, payload } of readAs01(inner)) {
    writeAs01(outer, actor, () => [{ type, at, payload }], 'per-user');
  }
  fs.rmSync(path.join(inner, 'palimtex'), { recursive: true });
}

/** The next number of 0.1, which counted each kind for itself. */
export function nextIdAs01(state: ProjectedState, kind: IdKind): string {
  state.counters[kind] += 1;
  return formatId(kind, state.counters[kind], state.idNamespace);
}

type Write = (
  root: string,
  actor: EventActor,
  work: (state: ProjectedState) => EventDraft[],
) => unknown;

/** One entry after another, each written when its writer's clock says `clock` minutes past ten. */
export const writesWith =
  (write: Write, next: typeof nextId = nextId) =>
  (root: string, clock: number, actor: EventActor) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(START + clock * MINUTE);
    const put = (type: string, payload: Record<string, unknown>) =>
      void write(root, actor, () => [{ type, payload }]);
    return {
      put,
      comment: (body?: string) => {
        let commentId = '';
        const at = new Date().toISOString();
        write(root, actor, (state) => {
          commentId = next(state, 'comment');
          const comment = {
            ...{ commentId, body: body ?? `Comment ${commentId}`, author: actor, status: 'open' },
            ...{ replies: [], linkedRevisionIds: [], conflictsWithCommentIds: [] },
            anchor: { anchorId: next(state, 'anchor'), historical: {}, current: {} },
            ...{ createdAt: at, updatedAt: at },
          };
          return [{ type: 'comment.created', payload: { comment } }];
        });
        return commentId;
      },
      suggestion: (commentIds: string[] = [], explanation?: string) => {
        let revisionId = '';
        const at = new Date().toISOString();
        write(root, actor, (state) => {
          const batchId = next(state, 'batch');
          revisionId = next(state, 'revision');
          const batch = {
            ...{ batchId, name: batchId, status: 'open', revisionIds: [revisionId] },
            origin: actor.kind === 'agent' ? 'agent_structured' : 'manual_suggesting',
            provenance: { author: actor.name, createdAt: at },
          };
          const revision = {
            ...{ revisionId, batchId, commentIds, status: 'pending' },
            ...{ assetOps: [], citedHistoryIds: [], verificationFindings: [] },
            ...{
              explanation: explanation ?? revisionId,
              sourceOps: [],
              createdAt: at,
              updatedAt: at,
            },
          };
          return [
            { type: 'batch.created', payload: { batch } },
            { type: 'revision.proposed', payload: { revision } },
          ];
        });
        return revisionId;
      },
      reply: (commentId: string, body?: string) =>
        put('comment.replied', {
          commentId,
          reply: { replyId: `REP-${commentId}-${clock}`, ...(body ? { body } : {}) },
        }),
      resolve: (commentId: string) =>
        put('comment.status_changed', { commentId, status: 'resolved' }),
      reopen: (commentId: string) => put('comment.reopened', { commentId }),
      accept: (revisionId: string) => put('revision.accepted', { revisionId }),
      conflict: (revisionId: string) => put('revision.conflicted', { revisionId }),
    };
  };

/** What can be seen of a history, told by words and not by numbers. */
export function shown({ comments, revisions }: ProjectedState): {
  comments: Record<string, { status: string; replies: string[]; suggestions: string[] }>;
  suggestions: Record<string, { status: string; batch: string }>;
} {
  const words = (id: string) => revisions.get(id)?.explanation ?? `${id}?`;
  return {
    comments: Object.fromEntries(
      [...comments.values()].map(({ body, status, replies, linkedRevisionIds }) => [
        body,
        {
          status,
          replies: replies.map((reply) => reply.body),
          suggestions: linkedRevisionIds.map(words),
        },
      ]),
    ),
    suggestions: Object.fromEntries(
      [...revisions.values()].map(({ explanation, status, batchId }) => [
        explanation,
        { status, batch: batchId },
      ]),
    ),
  };
}
