/**
 * The numbers of a paper's things (`C001`, `C-ann-004`, `BLD-k7qm-000012`): their shapes, and where
 * a record names them. Words of people, paths and other plain values are told apart from numbers
 * here, so one that somebody wrote in a sentence is never taken for a thing's.
 */

export type IdKind =
  | 'round'
  | 'comment'
  | 'revision'
  | 'batch'
  | 'anchor'
  | 'session'
  | 'build'
  | 'checkpoint'
  | 'request';

export const ID_CONFIG: Record<IdKind, { prefix: string; width: number }> = {
  round: { prefix: 'R', width: 3 },
  comment: { prefix: 'C', width: 3 },
  revision: { prefix: 'REV-', width: 3 },
  batch: { prefix: 'BATCH-', width: 3 },
  anchor: { prefix: 'ANC-', width: 4 },
  session: { prefix: 'SES-', width: 3 },
  build: { prefix: 'BLD-', width: 6 },
  checkpoint: { prefix: 'CKP-', width: 3 },
  request: { prefix: 'SEND-', width: 3 },
};

const ID_SHAPES = (Object.keys(ID_CONFIG) as IdKind[]).map(
  (kind) => [kind, new RegExp(`^${ID_CONFIG[kind].prefix}(?:-?[a-z0-9]+-)?\\d+$`)] as const,
);

const isDigit = (code: number): boolean => code >= 48 && code <= 57;

/** What an ID names (`C-ann-004`: a comment), undefined for any other text. */
export function idKindOf(id: string): IdKind | undefined {
  // Nearly every text is not one: only a short one that ends in a digit is looked at.
  if (id.length > 40 || !isDigit(id.charCodeAt(id.length - 1))) return undefined;
  return ID_SHAPES.find(([, shape]) => shape.test(id))?.[0];
}

/** The number at the end of a text that begins with `prefix`; 0 when there is none. */
export function parseNumericSuffix(id: unknown, prefix: string): number {
  if (typeof id !== 'string' || !id.startsWith(prefix)) {
    return 0;
  }
  const m = id.match(/(\d+)$/);
  if (!m?.[1]) return 0;
  const num = Number.parseInt(m[1], 10);
  return Number.isFinite(num) && num > 0 ? num : 0;
}

/** An ID's number, without its kind and name (`C-ann-004`: 4). */
export function idNumberOf(id: string): number {
  return parseNumericSuffix(id, '');
}

/** What stands between an ID's kind and its number: a person's name, or a code (`C-ann-004`: ann). */
export function idNamePartOf(id: string): string | undefined {
  return /^[A-Z]+-([a-z0-9]+)-\d+$/.exec(id)?.[1];
}

/** An ID of this kind; `namePart` as in {@link idNamePartOf}. */
export function formatId(kind: IdKind, number: number, namePart?: string): string {
  const { prefix, width } = ID_CONFIG[kind];
  const digits = String(number).padStart(width, '0');
  if (!namePart) return `${prefix}${digits}`;
  return `${prefix.endsWith('-') ? prefix : `${prefix}-`}${namePart}-${digits}`;
}

/** Words of people and agents, and values that name nothing: never changed. */
export const WORDS: ReadonlySet<string> = new Set([
  ...['body', 'name', 'previousName', 'note', 'reason', 'explanation', 'instruction', 'onBehalfOf'],
  ...['quote', 'prefix', 'suffix', 'expectedOriginal', 'replacement', 'contextPrefix', 'error'],
  ...['contextSuffix', 'selectedText', 'nearbyText', 'conflictReason', 'appliedReason', 'pdfError'],
  ...['ifApproved', 'sectionId', 'todoType', 'suggestedTodoType', 'author', 'agentName', 'label'],
  ...['warnings', 'verificationFindings', 'externalAuthor', 'externalAnnotationId', 'command'],
  ...['sourcePdfFileName', 'message', 'abortReason', 'answerNote', 'engineSource', 'astPath'],
  ...['words', 'reference'],
]);
/** Values that name nothing of the project: hashes, times, kinds, and numbers of their own. */
export const PLAIN: ReadonlySet<string> = new Set([
  ...['status', 'kind', 'annotationKind', 'origin', 'outcome', 'source', 'engine', 'from', 'to'],
  ...['buildType', 'artifactLifecycle', 'gitPolicy', 'gitCommit', 'commit', 'ref', 'subtype'],
  ...['at', 'createdAt', 'updatedAt', 'startedAt', 'compiledAt', 'publishedAt', 'reservedAt'],
  ...['abortedAt', 'buildPublishedAt', 'externalTimestamp', 'leftAt', 'leftOn', 'date'],
  ...['deletedAt', 'deletedReason', 'sha256', 'baseSha256', 'pdfSha256', 'synctexSha256'],
  'replacesSha256',
  ...['pdfBuildHash', 'fingerprint', 'proposalFingerprint', 'sourceStateHash', 'snapshotId'],
  ...['canonicalParentSourceStateHash', 'proposedParentSourceStateHash', 'sourceSnapshotId'],
  ...['proposedParentSnapshotId', 'canonicalParentSnapshotId', 'buildAssociation', 'fileId'],
  ...['opId', 'assetOpId', 'replyId', 'txId', 'moveId', 'reviewSessionId', 'taskId'],
  ...['logicalPath', 'sourceInventoryRootTex', 'delegatedDecisions', 'inPlaceOf', 'without'],
  ...['occurrence', 'index', 'total', 'otherCopies'],
  'cleanup',
]);
/** Paths as the project sees them. */
export const PATHS: ReadonlySet<string> = new Set([
  ...['relPath', 'targetRelPath', 'stagedRelPath', 'stagingRelDir', 'pdfRelPath', 'document'],
  ...['sourcePdfRelPath', 'projectRootTex', 'manifestRelPath', 'synctexRelPath', 'fromRenderDir'],
  ...['compileRootRelPath', 'toRenderDir', 'dirs', 'rootPdfs', 'keptFile'],
]);

export const isActor = (value: object): boolean =>
  'name' in value &&
  ['human', 'agent', 'system'].includes(String((value as { kind?: unknown }).kind));

/** Sentences PalimTeX writes where a person's words can also be, each with a number in it. */
const SENTENCES_WITH_NUMBERS = [
  /^Made the Proposed PDF \S+ the Original$/, // verify/make-original.ts
  /^Amended \S+$/, // revisions/index.ts
  /^Updated suggestion \S+ in place$/, // Document View
  /^(?:Figure|Updated figure) file\(s\) .+ from session \S+[.;] /, // sessions/index.ts
];

/** Whether the text of a `reason` or an `explanation` is PalimTeX's own, with a number in it. */
export const isSentenceWithNumber = (key: string, text: string): boolean =>
  (key === 'reason' || key === 'explanation') &&
  SENTENCES_WITH_NUMBERS.some((sentence) => sentence.test(text));

/** PalimTeX's own sentence with the numbers in it, and `names`, as `now` gives them. */
export function rewordSentence(
  text: string,
  now: (name: string) => string,
  names: readonly string[] = [],
): string {
  const escaped = names.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const any = [...escaped, '[A-Z]+(?:-[a-z0-9]+)?-?\\d+'].join('|');
  return text.replace(new RegExp(`(?<![\\w./-])(?:${any})(?![\\w/-])`, 'g'), now);
}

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

/** What the group of an agent's format change is called: core made it, so core knows it again. */
export const FORMAT_GROUP = 'format-change-';
/** Groups are named after a batch: suggestions a session captured together, and a format change. */
const GROUPS_OF_BATCH = ['GRP-', FORMAT_GROUP];

/**
 * A record with every number in it as `now` gives it; the record itself when none changes. Words,
 * paths and what a merged folder called a thing (`mergedFrom`) stay as they are.
 */
export function renameIds<T>(record: T, now: (id: string) => string): T {
  return renamed(record, '', now) as T;
}

function renamed(value: unknown, key: string, now: (id: string) => string): unknown {
  if (typeof value === 'string') {
    if (isSentenceWithNumber(key, value)) return rewordSentence(value, now);
    if (WORDS.has(key) || PLAIN.has(key) || PATHS.has(key)) return value;
    const group = key === 'groupId' && GROUPS_OF_BATCH.find((name) => value.startsWith(name));
    if (group) return `${group}${renamed(value.slice(group.length), '', now) as string}`;
    if (key === 'citedHistoryIds') {
      return value
        .split(':')
        .map((id) => (idKindOf(id) ? now(id) : id))
        .join(':');
    }
    return idKindOf(value) ? now(value) : value;
  }
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const items = value.map((item) => renamed(item, key, now));
    return items.some((item, index) => item !== value[index]) ? items : value;
  }
  if (key === 'mergedFrom' || isActor(value)) return value;
  let changed: Record<string, unknown> | undefined;
  for (const [name, item] of Object.entries(value)) {
    const is = renamed(item, name, now);
    if (is !== item) (changed ??= { ...value })[name] = is;
  }
  return changed ?? value;
}
