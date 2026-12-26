import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  type EventActor,
  type EventDraft,
  type IdKind,
  type MergedFrom,
  type PalimtexEvent,
  type ProjectedState,
  idKindOf,
  idNamespaceOf,
  idNumberOf,
  nextId,
} from '../events/index.js';
import { MAKES } from '../events/order.js';
import { type PdfBuildRecord, pdfBuildStreamKey } from '../pdf/builds.js';
import type { Revision } from '../revisions/types.js';
import { toPosix } from '../util/paths.js';

/**
 * How the records of an inner PalimTeX folder read once they are the outer project's (`index.ts`
 * does the merging): numbers the outer project already uses replaced by new ones, wherever they
 * are named, and paths as seen from the outer project. Words are never changed.
 */

/** An inner folder holds something this version does not know how to carry over. */
export class UnknownRecordError extends Error {}

/** Every number a record gives or names; not one that somebody wrote in words. */
export function idsNamedIn(value: unknown, found = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    // One by one, or as history is cited: `R001:C003`.
    for (const id of value.split(':')) if (idKindOf(id)) found.add(id);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) if (!WORDS.has(key)) idsNamedIn(item, found);
  }
  return found;
}

/**
 * The numbers of an inner folder's things in the outer project: their own while it does not use
 * them, else the next free one of whoever made the thing (`nextId`, so inside `transact`).
 */
export class Renumbering {
  /** Every number of the inner folder met so far, and the outer project's. */
  readonly numbers: Map<string, string>;
  /** `known` ones whose thing was made in an earlier merge. */
  private readonly before: Set<string>;
  /** Names of suggestions accepted together, as `numbers`. */
  readonly groups: Map<string, string>;

  constructor(
    private readonly outer: ProjectedState,
    private readonly input: {
      folder: string;
      /** Numbers the outer project uses. */
      taken: ReadonlySet<string>;
      /** Numbers the inner folder uses: none of them is handed out as a new one. */
      inner: Iterable<string>;
      /** What an earlier merge of this folder gave (it was interrupted, or the folder went on). */
      known: ReadonlyMap<string, string>;
      knownGroups: ReadonlyMap<string, string>;
      /** Numbers carry a person's name (`C-ann-004`). */
      perPerson: boolean;
    },
  ) {
    this.numbers = new Map(input.known);
    this.before = new Set(this.numbers.keys());
    this.groups = new Map(input.knownGroups);
    for (const id of input.inner) {
      const kind = idKindOf(id)!;
      outer.counters[kind] = Math.max(outer.counters[kind], idNumberOf(id));
    }
  }

  private give(id: string, actor: EventActor): string {
    const kind: IdKind = idKindOf(id)!;
    let number = id;
    if (this.input.taken.has(id)) {
      this.outer.idNamespace = this.input.perPerson ? idNamespaceOf(actor) : undefined;
      number = nextId(this.outer, kind);
    }
    this.numbers.set(id, number);
    return number;
  }

  /** The number of a thing named anywhere. */
  of(id: string, actor: EventActor): string {
    return this.numbers.get(id) ?? this.give(id, actor);
  }

  /**
   * The number of a thing made here. One made under a number that an earlier merge brought over
   * already is another thing (the folder was put back from a backup, and went on from there).
   */
  made(id: string, actor: EventActor): string {
    if (!this.before.delete(id)) return this.of(id, actor);
    return this.give(id, actor);
  }

  /** Suggestions accepted together: a name the outer project uses too must not join them up. */
  group(name: string): string {
    const known = this.groups.get(name);
    if (known) return known;
    const used = new Set([...this.outer.revisions.values()].map((revision) => revision.groupId));
    let mine = name;
    for (let n = 1; used.has(mine); n += 1) {
      mine = `${name} (${this.input.folder}${n > 1 ? ` ${n}` : ''})`;
    }
    this.groups.set(name, mine);
    return mine;
  }
}

export interface RemapContext {
  /** The inner project's folder, as seen from the outer one (POSIX). */
  folder: string;
  innerRoot: string;
  outerRoot: string;
  outerProjectId: string;
  /** Where the inner folder's `palimtex/` is put, for its files that have no other place. */
  setAside: string;
  numbers: Renumbering;
  /** Staged pictures that needed another name. */
  stagedNames: ReadonlyMap<string, string>;
  /** What the inner project has under its own numbers. */
  inner: ProjectedState;
  /** What the suggestions waiting there hash to, under their old numbers and their new ones. */
  proposal?: { was: string; now: string };
  /** Where a session of the outer project stages outside it, by its number there. */
  sessionDir: (sessionId: string) => string;
}

/** Words of people and agents, and values that name nothing: never changed. */
const WORDS = new Set([
  ...['body', 'name', 'previousName', 'note', 'reason', 'explanation', 'instruction', 'onBehalfOf'],
  ...['quote', 'prefix', 'suffix', 'expectedOriginal', 'replacement', 'contextPrefix', 'error'],
  ...['contextSuffix', 'selectedText', 'nearbyText', 'conflictReason', 'appliedReason', 'pdfError'],
  ...['ifApproved', 'sectionId', 'todoType', 'suggestedTodoType', 'author', 'agentName', 'label'],
  ...['warnings', 'verificationFindings', 'externalAuthor', 'externalAnnotationId', 'command'],
  ...['sourcePdfFileName', 'message', 'abortReason', 'answerNote', 'engineSource', 'astPath'],
  'words',
]);
/** Values that name nothing of the project: hashes, times, kinds, and numbers of their own. */
const PLAIN = new Set([
  ...['status', 'kind', 'annotationKind', 'origin', 'outcome', 'source', 'engine', 'from', 'to'],
  ...['buildType', 'artifactLifecycle', 'gitPolicy', 'gitCommit', 'commit', 'ref', 'subtype'],
  ...['at', 'createdAt', 'updatedAt', 'startedAt', 'compiledAt', 'publishedAt', 'reservedAt'],
  ...[
    'abortedAt',
    'buildPublishedAt',
    'externalTimestamp',
    'leftAt',
    'leftOn',
    'date',
    'deletedAt',
  ],
  ...['deletedReason', 'sha256', 'baseSha256', 'pdfSha256', 'synctexSha256', 'pdfBuildHash'],
  ...['fingerprint', 'proposalFingerprint', 'sourceStateHash', 'canonicalParentSourceStateHash'],
  ...[
    'proposedParentSourceStateHash',
    'snapshotId',
    'sourceSnapshotId',
    'proposedParentSnapshotId',
  ],
  ...['canonicalParentSnapshotId', 'buildAssociation', 'fileId', 'opId', 'assetOpId', 'replyId'],
  ...['txId', 'moveId', 'reviewSessionId', 'taskId', 'logicalPath', 'sourceInventoryRootTex'],
]);
/** Paths as the project sees them. */
const PATHS = new Set([
  ...['relPath', 'targetRelPath', 'stagedRelPath', 'stagingRelDir', 'pdfRelPath', 'document'],
  ...['sourcePdfRelPath', 'projectRootTex', 'manifestRelPath', 'synctexRelPath', 'fromRenderDir'],
  ...['compileRootRelPath', 'toRenderDir', 'dirs', 'rootPdfs', 'keptFile'],
]);

/** Whether a field's name says what its text is; a new field that names something must be added. */
export const isKnownField = (key: string): boolean =>
  WORDS.has(key) ||
  PLAIN.has(key) ||
  PATHS.has(key) ||
  ['groupId', 'stagingAbsDir', 'rootTex', 'path', 'streamKey', 'projectId'].includes(key);

const isAbsolute = (value: string) => path.isAbsolute(value) || path.win32.isAbsolute(value);

/** A path of the inner project, as the outer project sees it. */
export function pathFromOuter(ctx: RemapContext, value: string, actor: EventActor): string {
  if (!value) return value;
  if (isAbsolute(value)) {
    const rel = path.relative(ctx.outerRoot, value);
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? toPosix(rel) : value;
  }
  const rel = path.posix.normalize(toPosix(value));
  if (rel === 'palimtex' || rel.startsWith('palimtex/')) return storedPath(ctx, rel, actor);
  const joined = path.posix.join(ctx.folder, rel);
  // A record of the inner folder that already names the file from the outer project.
  if (rel === ctx.folder || rel.startsWith(`${ctx.folder}/`)) {
    const there = (candidate: string) => fs.existsSync(path.join(ctx.outerRoot, candidate));
    if (!there(joined) && there(rel)) return rel;
  }
  return joined;
}

/** Where a file of the inner `palimtex/` is once merged. */
function storedPath(ctx: RemapContext, rel: string, actor: EventActor): string {
  const [, area = '', kind = '', third = '', fourth = ''] = rel.split('/');
  const number = (id: string) => (idKindOf(id) ? ctx.numbers.of(id, actor) : id);
  const under = (...parts: string[]) => {
    const rest = rel.split('/').slice(parts.length);
    return [...parts, ...rest].join('/');
  };
  if (area === 'build' && kind === 'archive' && idKindOf(fourth) === 'build') {
    return under('palimtex', area, kind, third, number(fourth));
  }
  if (area === 'staging' && kind === 'assets') {
    return ctx.stagedNames?.get(rel) ?? rel;
  }
  if (area === 'staging' && kind === 'sessions') {
    return under('palimtex', area, kind, number(third));
  }
  return `${ctx.setAside}/${rel}`;
}

const isActor = (value: object): boolean =>
  'name' in value &&
  ['human', 'agent', 'system'].includes(String((value as { kind?: unknown }).kind));

/** The folder a thing was first made in, when it came from an inner one. */
const earlierOf = (ctx: RemapContext, earlier: MergedFrom): MergedFrom => ({
  ...earlier,
  folder: path.posix.join(ctx.folder, earlier.folder),
  ...(earlier.earlier ? { earlier: earlierOf(ctx, earlier.earlier) } : {}),
});

function mergedFrom(ctx: RemapContext, id: string, record: object): MergedFrom {
  const earlier = (record as { mergedFrom?: MergedFrom }).mergedFrom;
  return { folder: ctx.folder, id, ...(earlier ? { earlier: earlierOf(ctx, earlier) } : {}) };
}

/** A PDF build's record (or its reservation): its document named from both folders. */
function remapBuild(ctx: RemapContext, build: PdfBuildRecord, actor: EventActor): PdfBuildRecord {
  const { artifacts, ...rest } = build;
  const compileRoot = build.compileRootRelPath ?? '.';
  const document = build.projectRootTex ?? path.posix.join(compileRoot, toPosix(build.rootTex));
  const projectRootTex = pathFromOuter(ctx, document, actor);
  const { proposal } = ctx;
  const walked = remapFields(ctx, rest, actor) as Omit<PdfBuildRecord, 'artifacts'>;
  const manifestRelPath = artifacts && pathFromOuter(ctx, artifacts.manifestRelPath, actor);
  return {
    ...walked,
    projectId: ctx.outerProjectId,
    projectRootTex,
    streamKey: pdfBuildStreamKey(projectRootTex, build.buildType),
    ...(proposal && build.proposalFingerprint === proposal.was
      ? { proposalFingerprint: proposal.now }
      : {}),
    ...(artifacts
      ? {
          compileRootRelPath: pathFromOuter(ctx, compileRoot, actor),
          artifacts: {
            ...artifacts,
            manifestRelPath: manifestRelPath!,
            // Kept with its record, also one an older version kept in the render folder.
            ...(artifacts.pdfRelPath ? { pdfRelPath: archivedPdf(manifestRelPath!) } : {}),
            ...(artifacts.synctexRelPath
              ? { synctexRelPath: pathFromOuter(ctx, artifacts.synctexRelPath, actor) }
              : {}),
          },
        }
      : {}),
  } as PdfBuildRecord;
}

/** Where a build's PDF is kept, beside its record's `manifest.json`. */
export const archivedPdf = (manifestRelPath: string): string =>
  `${path.posix.dirname(manifestRelPath)}/manuscript.pdf`;

const isBuildLike = (value: object): value is PdfBuildRecord =>
  'buildType' in value && 'streamKey' in value;

/**
 * Any record of the inner folder (an entry's payload, a comment, a suggestion, a build …) as the
 * outer project holds it.
 */
export function remapRecord<T>(ctx: RemapContext, record: T, actor: EventActor): T {
  return remapValue(ctx, record, '', {}, actor) as T;
}

/** Sentences PalimTeX writes where a person's words can also be, each with a number in it. */
const SENTENCES_WITH_NUMBERS = [
  /^Made the Proposed PDF \S+ the Original$/, // verify/make-original.ts
  /^Amended \S+$/, // revisions/index.ts
  /^Updated suggestion \S+ in place$/, // Document View
  /^(?:Figure|Updated figure) file\(s\) .+ from session \S+[.;] /, // sessions/index.ts
];

/**
 * Whether a text is PalimTeX's own, not a person's or an agent's words, and the files it can be
 * about: why a suggestion no longer fits its file, or is in it already.
 */
function ownSentence(
  ctx: RemapContext,
  key: string,
  text: string,
  parent: object,
): { files: string[] } | undefined {
  if (key === 'conflictReason' || key === 'appliedReason') {
    return { files: filesOfSuggestion((parent as { revisionId?: string }).revisionId, ctx) };
  }
  if (key !== 'reason' && key !== 'explanation') return undefined;
  const { [CAUSE]: about } = parent as { [CAUSE]?: string };
  if (about !== undefined) return { files: filesOfSuggestion(about, ctx) };
  return SENTENCES_WITH_NUMBERS.some((sentence) => sentence.test(text)) ? { files: [] } : undefined;
}

/** Marks a payload whose reason PalimTeX wrote about this suggestion (never stored). */
const CAUSE = Symbol('the suggestion a reason of PalimTeX’s own is about');

/** A closed suggestion's decision, when its reason is the one PalimTeX found it applied by. */
function withCause(ctx: RemapContext, record: object): object {
  const { revisionId, decision } = record as Partial<Revision>;
  if (!revisionId || decision?.outcome !== 'closed_as_applied') return record;
  if (decision.reason !== ctx.inner.revisions.get(revisionId)?.appliedReason) return record;
  return { ...record, decision: { ...decision, [CAUSE]: revisionId } };
}

function filesOfSuggestion(revisionId: string | undefined, ctx: RemapContext): string[] {
  const revision = revisionId ? ctx.inner.revisions.get(revisionId) : undefined;
  const files = [
    ...(revision?.sourceOps ?? []).map((op) => op.relPath),
    ...(revision?.assetOps ?? []).map((op) => op.targetRelPath),
  ];
  return [...new Set(files)].sort((a, b) => b.length - a.length);
}

/** PalimTeX's own sentence with the numbers and files as they are now. */
function rewordNumbers(
  ctx: RemapContext,
  text: string,
  files: readonly string[],
  actor: EventActor,
): string {
  const escaped = files.map((file) => file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const names = [...escaped, '[A-Z]+(?:-[a-z0-9]+)?-?\\d+'].join('|');
  return text.replace(new RegExp(`(?<![\\w./-])(?:${names})(?![\\w/-])`, 'g'), (name) => {
    if (files.includes(name)) return pathFromOuter(ctx, name, actor);
    return ctx.numbers.numbers.get(name) ?? name;
  });
}

function remapFields(ctx: RemapContext, record: object, actor: EventActor): object {
  const value = withCause(ctx, record);
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => item !== undefined && key !== 'mergedFrom')
      .map(([key, item]) => [key, remapValue(ctx, item, key, value, actor)]),
  );
}

function remapValue(
  ctx: RemapContext,
  value: unknown,
  key: string,
  parent: object,
  actor: EventActor,
): unknown {
  if (Array.isArray(value)) return value.map((item) => remapValue(ctx, item, key, parent, actor));
  if (value && typeof value === 'object') {
    if (isActor(value)) return value;
    if (isBuildLike(value)) return remapBuild(ctx, value, actor);
    return remapFields(ctx, value, actor);
  }
  if (typeof value !== 'string') return value;
  const own = ownSentence(ctx, key, value, parent);
  if (own) return rewordNumbers(ctx, value, own.files, actor);
  if (WORDS.has(key) || PLAIN.has(key)) return value;
  if (key === 'citedHistoryIds') {
    const parts = value.split(':');
    return parts.map((id) => (idKindOf(id) ? ctx.numbers.of(id, actor) : id)).join(':');
  }
  if (key === 'groupId') return ctx.numbers.group(value);
  const { sessionId, stagingAbsDir } = parent as { sessionId?: string; stagingAbsDir?: string };
  // A session's copy outside the project is in a folder named after the project.
  if (sessionId && stagingAbsDir && (key === 'stagingAbsDir' || key === 'stagingRelDir')) {
    const dir = ctx.sessionDir(ctx.numbers.of(sessionId, actor));
    return key === 'stagingAbsDir' ? dir : toPosix(path.relative(ctx.outerRoot, dir));
  }
  // A build's own is relative to the folder it was compiled in (`remapBuild`).
  if (key === 'rootTex') return isBuildLike(parent) ? value : pathFromOuter(ctx, value, actor);
  // What a Redline was made against: a folder or file, or a git ref.
  if (key === 'path') return pathFromOuter(ctx, value, actor);
  if (PATHS.has(key)) return pathFromOuter(ctx, value, actor);
  if (key === 'streamKey' || key === 'projectId') return value;
  if (idKindOf(value)) return ctx.numbers.of(value, actor);
  if (value && fs.existsSync(path.join(ctx.innerRoot, value))) {
    throw new UnknownRecordError(
      `it has an entry naming a file (${value}) in a way this version of PalimTeX does not know`,
    );
  }
  return value;
}

/** The entries of an inner folder, in their order, as the outer project's. */
export function remapEvents(ctx: RemapContext, events: readonly PalimtexEvent[]): EventDraft[] {
  let rounds = 0;
  let activeRound: string | undefined;
  return events.map((event) => {
    const payload = { ...event.payload };
    const { actor } = event;
    // Entries of old versions left the round to be worked out.
    if (event.type === 'round.started') {
      payload.roundId ??= `R${String(rounds + 1).padStart(3, '0')}`;
      rounds = Math.max(rounds, idNumberOf(String(payload.roundId)));
      activeRound = String(payload.roundId);
    } else if (event.type === 'round.completed') {
      payload.roundId ??= activeRound;
      if (payload.roundId === activeRound) activeRound = undefined;
    }

    const makes = MAKES[event.type];
    const record = (makes?.record ? payload[makes.record] : payload) as
      Record<string, unknown> | undefined;
    const id = makes && record?.[makes.id];
    let origin: { mergedFrom: MergedFrom } | undefined;
    if (makes && record && typeof id === 'string' && idKindOf(id)) {
      // A PDF gets its number when it is reserved; its publication is about that one.
      if (event.type !== 'pdf.build_published') ctx.numbers.made(id, actor);
      const anchorId = (record.anchor as { anchorId?: unknown } | undefined)?.anchorId;
      if (typeof anchorId === 'string' && idKindOf(anchorId)) ctx.numbers.made(anchorId, actor);
      origin = { mergedFrom: mergedFrom(ctx, id, record) };
    }

    if (event.type === 'project.consolidated') {
      return { ...carried(ctx, event), payload: remapMerge(ctx, event.payload, actor) };
    }
    const about = String(payload.revisionId);
    const why = ctx.inner.revisions.get(about)?.appliedReason;
    if (
      ['revision.conflicted', 'revision.already_applied'].includes(event.type) ||
      (event.type === 'revision.closed' && why !== undefined && payload.reason === why)
    ) {
      Object.assign(payload, { [CAUSE]: about });
    }
    const remapped = remapRecord(ctx, payload, actor);
    if (event.type === 'pdf.artifacts_relocated') moveInWithRecords(ctx, payload, remapped, actor);
    const made = makes?.record
      ? { ...remapped, [makes.record]: { ...(remapped[makes.record] as object), ...origin } }
      : { ...remapped, ...origin };
    return { ...carried(ctx, event), payload: made };
  });
}

const carried = (ctx: RemapContext, { type, at, actor, eventId, hash }: PalimtexEvent) => ({
  type,
  at,
  actor,
  origin: { folder: ctx.folder, eventId, hash },
});

/** An inner folder that had itself taken in another one: which numbers it gave, as they are now. */
function remapMerge(
  ctx: RemapContext,
  payload: Record<string, unknown>,
  actor: EventActor,
): Record<string, unknown> {
  const { folder, setAside, numbers, activeRoundId } = payload as {
    folder: string;
    setAside: string;
    numbers: Record<string, string>;
    activeRoundId?: string | null;
  };
  return {
    ...payload,
    folder: path.posix.join(ctx.folder, folder),
    setAside: pathFromOuter(ctx, setAside, actor),
    numbers: Object.fromEntries(
      Object.entries(numbers).map(([was, now]) => [was, ctx.numbers.of(now, actor)]),
    ),
    ...(activeRoundId ? { activeRoundId: ctx.numbers.of(activeRoundId, actor) } : {}),
  };
}

/** PDFs moved between render folders: each is kept with its build's record now. */
function moveInWithRecords(
  ctx: RemapContext,
  payload: Record<string, unknown>,
  remapped: Record<string, unknown>,
  actor: EventActor,
): void {
  const moved = payload.builds as Array<{ buildId: string }> | undefined;
  if (!Array.isArray(moved)) return;
  remapped.builds = moved.flatMap(({ buildId }) => {
    const manifest = ctx.inner.pdfBuilds.get(buildId)?.artifacts.manifestRelPath;
    return manifest
      ? [
          {
            buildId: ctx.numbers.of(buildId, actor),
            pdfRelPath: archivedPdf(pathFromOuter(ctx, manifest, actor)),
          },
        ]
      : [];
  });
}
