/**
 * To-dos are comments (`annotationKind: 'todo'`) that only people create and mark done. Agents
 * suggest one by tagging an ordinary comment (`suggestedTodoType`) and never write notes into
 * the manuscript itself. Browser-safe (re-exported by `@palimtex/core/browser`): no `node:`
 * imports.
 */
import type { SourceOp } from '../source/ops.js';
import { isClosedComment } from './status.js';
import type { CommentAnnotationKind } from './types.js';

/** The to-do types agents may suggest; people may also give their own words. */
export const TODO_TYPES = ['verify', 'evidence', 'write'] as const;
export type SuggestedTodoType = (typeof TODO_TYPES)[number];

export const TODO_TYPE_LABELS: Readonly<Record<SuggestedTodoType, string>> = {
  verify: 'Verify',
  evidence: 'Add evidence',
  write: 'Write more',
};

const MAX_TODO_TYPE_LENGTH = 60;

/** How older agent comments marked a task before `suggestedTodoType` existed. */
const LEGACY_TODO_PREFIX = /^\s*To-do \((verify|evidence|write)\):/i;

export function isTodoComment(c: { annotationKind?: CommentAnnotationKind }): boolean {
  return c.annotationKind === 'todo';
}

/** A to-do marked done (resolved, or superseded); it can be reopened. */
export function isDoneTodo(c: { annotationKind?: CommentAnnotationKind; status: string }): boolean {
  return isTodoComment(c) && isClosedComment(c);
}

export function isOpenTodo(c: { annotationKind?: CommentAnnotationKind; status: string }): boolean {
  return isTodoComment(c) && !isClosedComment(c) && c.status !== 'deleted';
}

/** One of the agent-suggestable types, from its id or label (`Verify`, `add evidence`). */
export function parseSuggestedTodoType(value: string | undefined): SuggestedTodoType | undefined {
  const wanted = (value ?? '').trim().toLowerCase();
  return TODO_TYPES.find(
    (type) => type === wanted || TODO_TYPE_LABELS[type].toLowerCase() === wanted,
  );
}

/**
 * A to-do type as stored: a known type by id, the person's own words trimmed, or undefined for
 * none. Throws on a custom type longer than 60 characters.
 */
export function normalizeTodoType(value: string | undefined): string | undefined {
  const trimmed = (value ?? '').trim().replace(/\s+/g, ' ');
  if (!trimmed) return undefined;
  const known = parseSuggestedTodoType(trimmed);
  if (known) return known;
  if (trimmed.length > MAX_TODO_TYPE_LENGTH) {
    throw new Error(`A to-do type is at most ${MAX_TODO_TYPE_LENGTH} characters.`);
  }
  return trimmed;
}

/** What a to-do type is called on screen: `Verify`, `Add evidence`, `Write more`, or as typed. */
export function todoTypeLabel(type: string | undefined): string {
  if (!type) return 'To-do';
  const known = parseSuggestedTodoType(type);
  return known ? TODO_TYPE_LABELS[known] : type;
}

/**
 * The to-do type an agent suggested for this comment: its `suggestedTodoType`, or (older agent
 * comments) a body starting `To-do (verify|evidence|write):`. Undefined for to-dos themselves.
 */
export function suggestedTodoTypeOf(c: {
  annotationKind?: CommentAnnotationKind;
  suggestedTodoType?: string;
  body: string;
  author: { kind: string };
}): SuggestedTodoType | undefined {
  if (isTodoComment(c) || c.annotationKind === 'highlight') return undefined;
  const tagged = parseSuggestedTodoType(c.suggestedTodoType);
  if (tagged) return tagged;
  if (c.author.kind !== 'agent') return undefined;
  const legacy = LEGACY_TODO_PREFIX.exec(c.body);
  return legacy ? parseSuggestedTodoType(legacy[1]) : undefined;
}

/** What to tell an agent that tried to write a note into the manuscript. */
export const NOTE_MARKER_HINT =
  'Put notes on an anchored comment: palimtex comments add … --suggest-todo <type>';

const NOTE_WORDS = String.raw`(?:TODO|FIXME|TBD|XXX|VERIFY|CHECK|PLACEHOLDER|CITATION NEEDED|\?{2,})(?![A-Za-z])`;

/**
 * Notes that do not belong in manuscript text. Deliberately narrow: coloured text is a note only
 * when it starts with a note word, and the todonotes or fixme commands only count when added.
 */
const NOTE_MARKERS: ReadonlyArray<{ name: string; pattern: RegExp }> = [
  { name: '% TODO comment', pattern: /(?<!\\)%[ \t]*(?:TODO|FIXME|XXX|TBD|VERIFY)\b/gi },
  {
    name: '\\todo or \\fixme',
    pattern: /\\(?:todo|fixme|fxnote|fxwarning|fxerror|fxfatal)(?![A-Za-z])/gi,
  },
  { name: 'TODO or FIXME', pattern: /(?<![A-Za-z])(?:TODO|FIXME)(?![A-Za-z])/g },
  { name: 'XXX', pattern: /(?<![A-Za-z0-9])XXX+(?![A-Za-z0-9])/g },
  {
    name: '[CITATION NEEDED]',
    pattern: /\[\s*(?:citations?|cite|references?|refs?|sources?)\s+needed\s*\]/gi,
  },
  {
    name: 'coloured placeholder',
    pattern: new RegExp(
      String.raw`(?:\\(?:textcolor|colorbox)\s*\{[^{}]*\}\s*\{|\\color\s*\{[^{}]*\})\s*\[?\s*${NOTE_WORDS}`,
      'gi',
    ),
  },
  { name: 'verify marker', pattern: /\[\s*(?:to\s+)?verify\b[^\]\n]*\]/gi },
  { name: 'verify marker', pattern: /\bVERIFY\s*:/g },
];

const count = (text: string, pattern: RegExp) => text.match(pattern)?.length ?? 0;

/** A `.tex` or `.bib` file, the manuscript text agents must not put notes into. */
const isManuscriptText = (relPath: string) => /\.(tex|bib)$/i.test(relPath);

/**
 * Notes that these edits add to `.tex` or `.bib` text: per file, the markers in each edited
 * passage (with its context) after the edit minus before it, so markers already there (a
 * document using todonotes, a moved paragraph) are not counted.
 */
export function findAddedNoteMarkers(
  ops: readonly SourceOp[],
): Array<{ relPath: string; marker: string }> {
  const added = new Map<string, Map<string, number>>();
  for (const op of ops) {
    if (!isManuscriptText(op.relPath)) continue;
    const before = `${op.contextPrefix}${op.expectedOriginal}${op.contextSuffix}`;
    const after = `${op.contextPrefix}${op.replacement}${op.contextSuffix}`;
    const byMarker = added.get(op.relPath) ?? new Map<string, number>();
    for (const { name, pattern } of NOTE_MARKERS) {
      byMarker.set(
        name,
        (byMarker.get(name) ?? 0) + count(after, pattern) - count(before, pattern),
      );
    }
    added.set(op.relPath, byMarker);
  }
  return [...added].flatMap(([relPath, byMarker]) =>
    [...byMarker].filter(([, n]) => n > 0).map(([marker]) => ({ relPath, marker })),
  );
}
