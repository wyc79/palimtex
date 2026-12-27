import type { AnchorCurrent } from '../anchors/index.js';
import type { Comment, Revision } from '../revisions/types.js';
import { type SourceOp, standsAlone } from '../source/ops.js';
import { canonicalJson } from '../util/canonical-json.js';
import { sha256 } from '../util/hash.js';
import type { EventDraft, PalimtexEvent, ProjectedState } from './index.js';

/**
 * Waiting suggestions and open comments whose place in the file changed and nothing else, as when
 * words are typed above them. A check of the files writes one entry for all such suggestions
 * (`revision.moved`) and one for all such comments (`comment.moved`), with their numbers and where
 * each is now. A whole entry for each (`revision.rebased`, `comment.reanchored`) has all of its
 * words again, and a save comes at every pause in typing (KF D176).
 *
 * What is read is the same as from whole entries, to the letter: `inShort` checks that before it
 * takes one's place. A version that does not know the short entries leaves them out, and looks for
 * the words from where it saw them last, as it does after a change made in another program. So a
 * mark is moved this way only while its words, with the text around them, stand once in the file;
 * one whose words do not, or no longer do, is written whole (`standsAlone`).
 */
interface MovedMarks {
  /** The files they are in, by the text that has them where the entry says. */
  files: Array<Pick<SourceOp, 'relPath' | 'baseSha256'>>;
  /**
   * Which words each is on, `CODE` letters a mark. Another computer may have written other ones
   * meanwhile: then the place is not of those, and they are looked for as ever.
   */
  words: string;
  /** Where each is; a suggestion that changes several places has a list. */
  from: Array<Place | Place[]>;
}

export interface MovedRevisions extends MovedMarks {
  revisionIds: string[];
}
export interface MovedComments extends MovedMarks {
  commentIds: string[];
}

/** One that did not move beside one that did keeps the text it was placed in. */
type Place = number | Pick<SourceOp, 'from' | 'baseSha256'>;

const CODE = 4;
const codeOf = (words: unknown): string => sha256(canonicalJson(words)).slice(0, CODE);

const aroundOp = (op: SourceOp) =>
  [op.contextPrefix, op.expectedOriginal, op.contextSuffix] as const;
const aroundAnchor = ({ prefix = '', quote = '', suffix = '' }: AnchorCurrent) =>
  [prefix, quote, suffix] as const;

/** Codes worked out already: a mark that moves again and again is on the same words. */
const CODES = new WeakMap<object, string>();
function codeKept<T extends object>(place: T, words: () => unknown): string {
  const kept = CODES.get(place) ?? codeOf(words());
  CODES.set(place, kept);
  return kept;
}
const codeOfOps = (ops: readonly SourceOp[]) => codeKept(ops, () => ops.map(aroundOp));
const codeOfAnchor = (current: AnchorCurrent) =>
  codeKept(current, () => [...aroundAnchor(current), current.status, current.confidence]);
/** `moved`, on the same words as what had `code`. */
const withCode = <T extends object>(moved: T | undefined, code: string): T | undefined => {
  if (moved) CODES.set(moved, code);
  return moved;
};

type Files = ReadonlyMap<string, string>;

/** `ops` at `places`; undefined where those are not of these ops. */
function opsAt(
  ops: readonly SourceOp[],
  places: readonly Place[],
  files: Files,
): SourceOp[] | undefined {
  if (places.length !== ops.length) return undefined;
  const moved: SourceOp[] = [];
  for (const [index, op] of ops.entries()) {
    const place = places[index]!;
    const { from, baseSha256 } =
      typeof place === 'number' ? { from: place, baseSha256: files.get(op.relPath) } : place;
    if (baseSha256 === undefined) return undefined;
    moved.push({ ...op, from, to: from + op.expectedOriginal.length, baseSha256 });
  }
  return moved;
}

/** A comment's place at `from`; undefined for one that is not on words in one of these files. */
function anchorAt(current: AnchorCurrent, from: Place, files: Files): AnchorCurrent | undefined {
  const baseSha256 = current.relPath === undefined ? undefined : files.get(current.relPath);
  if (typeof from !== 'number' || !current.quote || baseSha256 === undefined) return undefined;
  return { ...current, from, to: from + current.quote.length, candidateCount: 1, baseSha256 };
}

/** The marks of an entry, each as it stands there; none of a payload that has another shape. */
function marksOf(payload: Record<string, unknown>, key: 'revisionIds' | 'commentIds') {
  const { files, words, from } = payload as Partial<MovedMarks>;
  const ids = payload[key];
  if (!Array.isArray(ids) || !Array.isArray(files) || !Array.isArray(from)) return [];
  if (typeof words !== 'string') return [];
  const texts: Files = new Map(files.map(({ relPath, baseSha256 }) => [relPath, baseSha256]));
  return (ids as string[]).map((id, index) => ({
    id,
    code: words.slice(index * CODE, (index + 1) * CODE),
    from: from[index],
    files: texts,
  }));
}

/** Where a waiting suggestion of a `revision.moved` entry is now; none for one on other words. */
export function movedRevisions({ payload, unsure }: PalimtexEvent) {
  return marksOf(payload, 'revisionIds').flatMap(({ id, code, from, files }) => {
    if (from === undefined || unsure?.[id]) return [];
    const opsOf = ({ sourceOps }: Revision) =>
      codeOfOps(sourceOps) === code
        ? withCode(opsAt(sourceOps, Array.isArray(from) ? from : [from], files), code)
        : undefined;
    return [{ id, opsOf }];
  });
}

/** The same for the comments of a `comment.moved` entry. */
export function movedComments({ payload, unsure }: PalimtexEvent) {
  return marksOf(payload, 'commentIds').flatMap(({ id, code, from, files }) => {
    if (from === undefined || Array.isArray(from) || unsure?.[id]) return [];
    const placeOf = ({ anchor }: Comment) =>
      codeOfAnchor(anchor.current) === code
        ? withCode(anchorAt(anchor.current, from, files), code)
        : undefined;
    return [{ id, placeOf }];
  });
}

/** Whether every place of a suggestion can be found by its words alone. */
export const opsStandAlone = (
  ops: readonly SourceOp[],
  textOf: (relPath: string) => string | undefined,
): boolean =>
  ops.every((op) => {
    const text = textOf(op.relPath);
    return text !== undefined && standsAlone(text, op.from, aroundOp(op));
  });

/** Whether a comment's place can be found by its words alone. */
export function anchorStandsAlone(
  current: AnchorCurrent,
  textOf: (relPath: string) => string | undefined,
): boolean {
  const text = current.relPath === undefined ? undefined : textOf(current.relPath);
  if (text === undefined || current.from === undefined) return false;
  return standsAlone(text, current.from, aroundAnchor(current));
}

/** One short entry while it is put together. */
class Short {
  readonly ids: string[] = [];
  readonly files = new Map<string, string>();
  private words = '';
  private readonly from: Array<Place | Place[]> = [];

  add(id: string, code: string, from: Place | Place[]): void {
    this.ids.push(id);
    this.words += code;
    this.from.push(from);
  }

  marks(): MovedMarks {
    const files = [...this.files].map(([relPath, baseSha256]) => ({ relPath, baseSha256 }));
    return { files, words: this.words, from: this.from };
  }
}

const isSame = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

/**
 * The entries of a check of the files (`drafts`, each whole), those of marks that only moved put
 * together in one for suggestions and one for comments. `textOf`: the texts that were looked at.
 */
export function inShort(
  { revisions, comments }: Pick<ProjectedState, 'revisions' | 'comments'>,
  drafts: readonly EventDraft[],
  textOf: (relPath: string) => string | undefined,
): EventDraft[] {
  const suggestions = new Short();
  const notes = new Short();

  /** Whether it is in the short entry now. */
  const isPut = ({ type, payload }: EventDraft): boolean => {
    if (payload.again === true) return false;
    if (type === 'revision.rebased') {
      const { revisionId, sourceOps } = payload as { revisionId: string; sourceOps: SourceOp[] };
      const was = revisions.get(revisionId)!.sourceOps;
      const places = sourceOps.map(({ from, baseSha256 }, index): Place => {
        const isThere = was[index]?.from === from && was[index].baseSha256 === baseSha256;
        return isThere ? { from, baseSha256 } : from;
      });
      const files = new Map(suggestions.files);
      for (const [index, { relPath, baseSha256 }] of sourceOps.entries())
        if (typeof places[index] === 'number') files.set(relPath, baseSha256);
      if (!isSame(opsAt(was, places, files), sourceOps)) return false;
      if (!opsStandAlone(sourceOps, textOf)) return false;
      for (const [relPath, sha] of files) suggestions.files.set(relPath, sha);
      suggestions.add(revisionId, codeOfOps(was), places.length === 1 ? places[0]! : places);
      return true;
    }
    if (type === 'comment.reanchored') {
      const { commentId, anchor } = payload as { commentId: string; anchor: Comment['anchor'] };
      const { kind, current: was } = comments.get(commentId)!.anchor;
      const { relPath, baseSha256, from } = anchor.current;
      if (relPath === undefined || baseSha256 === undefined || from === undefined) return false;
      const files = new Map([...notes.files, [relPath, baseSha256]]);
      if (kind !== anchor.kind || !isSame(anchorAt(was, from, files), anchor.current)) return false;
      if (!anchorStandsAlone(anchor.current, textOf)) return false;
      notes.files.set(relPath, baseSha256);
      notes.add(commentId, codeOfAnchor(was), from);
      return true;
    }
    return false;
  };

  const whole = drafts.filter((draft) => !isPut(draft));
  const short: EventDraft[] = [];
  if (suggestions.ids.length > 0) {
    const payload = { ...suggestions.marks(), revisionIds: suggestions.ids };
    short.push({ type: 'revision.moved', payload: payload satisfies MovedRevisions });
  }
  if (notes.ids.length > 0) {
    const payload = { ...notes.marks(), commentIds: notes.ids };
    short.push({ type: 'comment.moved', payload: payload satisfies MovedComments });
  }
  return [...whole, ...short];
}
