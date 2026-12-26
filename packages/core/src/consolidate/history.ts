import * as path from 'node:path';
import {
  type EventActor,
  type EventDraft,
  type PalimtexEvent,
  type ProjectedState,
  idKindOf,
  projectState,
  transact,
} from '../events/index.js';
import { idNamePartOf, idsNamedIn } from '../events/ids.js';
import { withoutNames } from '../events/names.js';
import { byFile, inOrder } from '../events/order.js';
import { newCode } from '../events/writer.js';
import { SCHEMA_VERSION } from '../index.js';
import type { PdfBuildRecord } from '../pdf/builds.js';
import { computeProposalFingerprint } from '../revisions/index.js';
import { tempStagingDir } from '../sessions/index.js';
import { canonicalJson } from '../util/canonical-json.js';
import { sha256 } from '../util/hash.js';
import { type Inner, NotMerged, readDir, reviewEvents } from './inner.js';
import { type RemapContext, Renumbering, remapEvents, remapRecord } from './remap.js';

/**
 * The history of an inner folder as part of the outer project's: which entries are new, their
 * numbers, the one file they are written to, and the check that everything of both is there.
 */

/** Whom work that nobody did is put down to, and what numbers are looked up as. */
export const MERGER: EventActor = { kind: 'system', name: 'palimtex-consolidate' };
/** A folder's path as one name, in whatever script it is written. */
export const slugOf = (folder: string) =>
  folder
    .normalize('NFC')
    .replace(/[^\p{L}\p{M}\p{N}._-]+/gu, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(-60) || 'folder';

export interface NumberChange {
  was: string;
  now: string;
}

/** What earlier merges of this folder brought (one that was interrupted, or the folder went on). */
export interface Earlier {
  numbers: Map<string, string>;
  groups: Map<string, string>;
  hashes: Set<string>;
  setAside?: string;
}

export function earlierMerges(outer: readonly PalimtexEvent[], inner: Inner): Earlier {
  const mine = new Set(reviewEvents(inner).map((event) => event.hash));
  const earlier: Earlier = { numbers: new Map(), groups: new Map(), hashes: new Set() };
  for (const record of outer) {
    if (record.type !== 'project.consolidated' || record.payload.folder !== inner.folder) continue;
    if (record.origin) continue;
    const hashes = outer
      .filter((event) => event.streamId === record.streamId && event.origin)
      .map((event) => event.origin!.hash);
    // Another project that was in the same folder once is none of this one's.
    const same = hashes.some((hash) => mine.has(hash)) || (mine.size === 0 && hashes.length === 0);
    if (!same) continue;
    hashes.forEach((hash) => earlier.hashes.add(hash));
    const { numbers, groups } = record.payload as Record<string, Record<string, string>>;
    for (const [was, now] of Object.entries(numbers ?? {})) earlier.numbers.set(was, now);
    for (const [was, now] of Object.entries(groups ?? {})) earlier.groups.set(was, now);
    earlier.setAside = String(record.payload.setAside);
  }
  return earlier;
}

/** The entries to add and the numbers they were given, worked out on the outer project's state. */
export interface Draft {
  ctx: RemapContext;
  drafts: EventDraft[];
  fresh: PalimtexEvent[];
}

export function draftMerge(
  outerRoot: string,
  outerEvents: readonly PalimtexEvent[],
  outerState: ProjectedState,
  inner: Inner,
  input: {
    earlier: Earlier;
    setAside: string;
    projectId: string;
    stagedNames: Map<string, string>;
  },
): Draft {
  const { earlier } = input;
  const fresh = reviewEvents(inner).filter((event) => !earlier.hashes.has(event.hash));
  const taken = new Set<string>();
  for (const event of outerEvents) idsNamedIn(event.payload, taken);
  const archive = path.join(outerRoot, 'palimtex', 'build', 'archive');
  for (const day of readDir(archive).filter((name) => /^\d{4}-/.test(name))) {
    // A PDF that is there though no entry says so (another git branch's).
    for (const name of readDir(path.join(archive, day))) if (idKindOf(name)) taken.add(name);
  }
  const innerIds = new Set<string>();
  for (const event of inner.events) idsNamedIn(event.payload, innerIds);

  const ctx: RemapContext = {
    folder: inner.folder,
    innerRoot: inner.root,
    outerRoot,
    outerProjectId: input.projectId,
    setAside: input.setAside,
    numbers: new Renumbering(outerState, {
      folder: inner.folder,
      taken,
      inner: innerIds,
      known: earlier.numbers,
      knownGroups: earlier.groups,
      code: newCode([], outerEvents, [...innerIds].map(idNamePartOf), whatItBrings(inner)),
    }),
    stagedNames: input.stagedNames,
    inner: inner.state,
    sessionDir: (sessionId) => tempStagingDir(outerRoot, sessionId),
  };
  const drafts = remapEvents(ctx, fresh);

  // The Proposed PDF of the suggestions waiting there is still the one of those suggestions.
  const waiting = [...inner.state.revisions.values()];
  const was = computeProposalFingerprint(waiting);
  const now = computeProposalFingerprint(waiting.map((rev) => remapRecord(ctx, rev)));
  if (was && now) {
    ctx.proposal = { was, now };
    for (const { payload } of drafts) {
      const build = payload.build as PdfBuildRecord | undefined;
      if (build?.proposalFingerprint === was) build.proposalFingerprint = now;
    }
  }
  return { ctx, drafts, fresh };
}

const byKindAndNumber = (a: NumberChange, b: NumberChange) =>
  a.was.localeCompare(b.was, 'en', { numeric: true });

/** The entries as they would be read together with the history there is; nothing is written. */
export function asHistory(
  events: readonly PalimtexEvent[],
  drafts: readonly EventDraft[],
): PalimtexEvent[] {
  const written = drafts.map((draft, index) => ({
    ...{ schemaVersion: SCHEMA_VERSION, seq: index + 1, streamId: 'merged' },
    ...{ eventId: `merged-${index + 1}`, hash: `merged-${index + 1}`, prevHash: '' },
    ...{ type: draft.type, at: draft.at!, actor: draft.actor!, payload: draft.payload },
    origin: draft.origin!,
  }));
  return inOrder(byFile([...events, ...written]));
}

/** The numbers people use that changed (places in the text have numbers nobody sees). */
export function changedNumbers(numbers: Iterable<[string, string]>): NumberChange[] {
  return [...numbers]
    .filter(([was, now]) => was !== now && idKindOf(was) !== 'anchor')
    .map(([was, now]) => ({ was, now }))
    .sort(byKindAndNumber);
}

type Things = Pick<
  ProjectedState,
  | 'rounds'
  | 'comments'
  | 'batches'
  | 'revisions'
  | 'sessions'
  | 'pdfBuilds'
  | 'pdfBuildReservations'
  | 'checkpoints'
  | 'agentRequests'
>;
const THINGS: ReadonlyArray<[keyof Things, string]> = [
  ['rounds', 'round'],
  ['comments', 'comment'],
  ['batches', 'group of suggestions'],
  ['revisions', 'suggestion'],
  ['sessions', 'agent session'],
  ['pdfBuilds', 'PDF'],
  ['pdfBuildReservations', 'PDF'],
  ['checkpoints', 'checkpoint'],
  ['agentRequests', 'request to an agent'],
];

/**
 * A thing as it is written, but for where it came from and what its people are called: a person of
 * the inner folder can have another name in this project now. Undefined for none.
 */
const asRecorded = (thing: object | undefined): string | undefined =>
  thing && canonicalJson(withoutNames({ ...thing, mergedFrom: undefined }));

/**
 * Whether a history holds everything of the inner folder, each thing as it is there but for its
 * number and paths, and everything the outer project had, unchanged. Throws naming what is not.
 */
export function checkHistory(
  ctx: RemapContext,
  inner: Inner,
  history: readonly PalimtexEvent[],
  before?: { state: ProjectedState; activeRoundId: string | undefined },
): void {
  const hashes = new Set(inner.events.map((event) => event.hash));
  const mine = history.filter(
    (event) => event.origin?.folder === inner.folder && hashes.has(event.origin.hash),
  );
  const there = new Set(mine.map((event) => event.origin!.hash));
  if (reviewEvents(inner).some((event) => !there.has(event.hash))) {
    throw new NotMerged('not every entry of its history would be in this project');
  }
  const alone = projectState(mine);
  for (const [key, what] of THINGS) {
    for (const [id, thing] of inner.state[key] as Map<string, object>) {
      const carried = alone[key].get(ctx.numbers.of(id));
      if (asRecorded(carried) !== asRecorded(remapRecord(ctx, thing))) {
        throw new NotMerged(`the ${what} ${id} would not be the same afterwards`);
      }
    }
  }
  if (!before) return;
  const together = projectState([...history]);
  for (const [key, what] of THINGS) {
    for (const [id, thing] of before.state[key] as Map<string, object>) {
      const { mergedFrom } = thing as { mergedFrom?: { folder: string } };
      if (mergedFrom?.folder === inner.folder) continue;
      if (asRecorded(together[key].get(id)) !== asRecorded(thing)) {
        throw new NotMerged(`the ${what} ${id} of this project would not be the same afterwards`);
      }
    }
    const kept = new Set([...before.state[key].keys(), ...alone[key].keys()]);
    if (kept.size !== together[key].size) {
      throw new NotMerged(`not every ${what} would be in this project`);
    }
  }
  if (together.activeRoundId !== before.activeRoundId) {
    throw new NotMerged('the round in progress would be another one');
  }
}

const whatItBrings = (inner: Inner): string =>
  sha256(canonicalJson([inner.folder, inner.events.map((event) => event.hash)]));

/**
 * The new history file a merge writes, named after what it brings: the same folder merged on two
 * computers gives one file, not two that say the same.
 */
export function mergedHistoryFile(outerRoot: string, inner: Inner): { id: string; path: string } {
  const what = whatItBrings(inner);
  // It is in every entry's own number: plain letters, like a person's file.
  const name = inner.folder.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  const id = `merged-${name}-${what.slice(0, 8)}`.replace(/-{2,}/g, '-').slice(-60);
  return { id, path: path.join(outerRoot, 'palimtex', 'history', 'users', `${id}.jsonl`) };
}

/** Add the entries as one new history file. */
export function transactMerge(
  outerRoot: string,
  inner: Inner,
  actor: EventActor,
  work: (
    state: ProjectedState,
    events: PalimtexEvent[],
  ) => { drafts: EventDraft[]; check: (history: PalimtexEvent[]) => void },
): void {
  const { id } = mergedHistoryFile(outerRoot, inner);
  let check: (history: PalimtexEvent[]) => void = () => undefined;
  transact(
    outerRoot,
    actor,
    (state, events) => {
      const done = work(state, events);
      check = done.check;
      return done.drafts;
    },
    { ownFile: { id, check: (history) => check(history) } },
  );
}
