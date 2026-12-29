import type { RevisionBatch } from '../revisions/types.js';
import type { HistoryFile, PalimtexEvent } from './index.js';
import { isConverted } from './convert-01.js';
import { isLost, mayBeNone } from './damaged-lines.js';
import {
  type IdKind,
  formatId,
  idKindOf,
  idNamePartOf,
  idNumberOf,
  idsNamedIn,
  renameIds,
} from './ids.js';
import { MAKES, madeBy } from './order.js';
import { lastRead, markedCount, markedHash } from './seen.js';

/**
 * Two things with one number, told apart. Versions before 0.2 gave a number twice when a clock was
 * behind, on two git branches that were joined later, when two computers wrote one person's file,
 * and when an inner PalimTeX folder was taken in. Nothing is written for it: it is worked out each
 * time the history is read, from the entries alone, so every computer gets the same.
 *
 * - The thing made first, by its entry's time (then the lower hash), keeps the number.
 * - Each other is read under a number with a code from its entry's hash (`C-9c1e-003`), and so is
 *   its place in the text.
 * - An entry of an old file means the nearest one before it along its own chain, else (it is in
 *   another person's file) the last one made before it, by their times. One with a step means the
 *   one that kept the number among those its writer had read. Otherwise the one that kept it.
 * - 0.1 added the entries of an inner folder after the latest one of each person, whatever their
 *   times: those follow an entry of the project around it, and mean things that were added so too.
 *
 * What was converted from 0.1 (`convert-01.ts`) was told apart then: beside a file of 0.1 that comes
 * later it keeps its numbers, whatever the times, and its entries mean what they say.
 *
 * Where that leaves more than one, the entry says so (`unsure`): it goes with the likeliest, and
 * nobody is told that it is certain, nor does it decide anything (`projectState`).
 *
 * A damaged line can have held one of the two. Then nothing here says that the number was given
 * twice, and what was said about the lost one must not pass for being about the other
 * (`mayHaveGiven`).
 */

/** A thing whose number another one has too. */
interface Thing {
  /** Its first entry: a PDF's number is reserved, then the PDF is published. */
  entry: PalimtexEvent;
  isPublished: boolean;
  /** The number it was given. */
  number: string;
  /** The number it is read under. */
  id: string;
  /** Added by 0.1 from an inner folder, after what its writer had written here. */
  isAdded: boolean;
  /** It may have been on a damaged line: that is all that is known of it. */
  isLost?: true;
}

/** What an entry means by a number that several things had. */
interface Meant {
  id: string;
  /** The others it may mean as well, where nothing in the entries says which. */
  or: string[];
}

export interface ToldApart {
  /** The entries of each line, the numbers in them as they are read. An unchanged one is itself. */
  lines: PalimtexEvent[][];
  /** Of each number that several things had, which one kept: what the others are read as. */
  twice: ReadonlyMap<string, readonly string[]>;
}

const PUBLISHED = 'pdf.build_published';

const NO_NUMBERS: readonly string[] = [];

/** The numbers an entry gives: its thing's, and that of a comment's place in the text. */
export function given(event: PalimtexEvent): readonly string[] {
  if (!MAKES[event.type]) return NO_NUMBERS;
  const id = madeBy(event);
  const { comment } = event.payload as { comment?: { anchor?: { anchorId?: unknown } } };
  const anchorId = event.type === 'comment.created' ? comment?.anchor?.anchorId : undefined;
  if (typeof anchorId !== 'string') return id === undefined ? NO_NUMBERS : [id];
  return id === undefined ? [anchorId] : [id, anchorId];
}

/** What an entry is about, where it can be seen without going through all of it. */
const ABOUT = ['commentId', 'revisionId', 'requestId', 'checkpointId', 'sessionId', 'buildId'];

/** A number with a code, as a thing that did not keep its own is read (`C-9c1e-003`). */
const isCoded = (id: string): boolean => /^[0-9a-f]{4,}$/.test(idNamePartOf(id) ?? '');

/** The length of a code, unless that one is in use. */
const CODE = 4;

/**
 * `lines`: every entry once, those of each file in its order. `files`: the files as they are, for
 * what a writer had read of each.
 */
export function tellApart(
  lines: readonly PalimtexEvent[][],
  files: readonly HistoryFile[],
): ToldApart {
  const makers = new Map<string, PalimtexEvent[]>();
  for (const line of lines) {
    for (const event of line) {
      for (const id of given(event)) {
        const others = makers.get(id);
        if (others) others.push(event);
        else makers.set(id, [event]);
      }
    }
  }
  const twice = new Set<string>();
  for (const [id, entries] of makers) if (areSeveral(entries) && idKindOf(id)) twice.add(id);
  const isOne = (id: unknown) => typeof id === 'string' && !makers.has(id) && isCoded(id);
  const namesOne = ({ type, payload }: PalimtexEvent) => {
    for (const key of ABOUT) if (isOne(payload[key])) return true;
    if (type !== 'revision.moved' && type !== 'comment.moved') return false;
    return ((payload.revisionIds ?? payload.commentIds) as unknown[]).some(isOne);
  };
  const isToldApart = (event: PalimtexEvent) => namesOne(event) || isLostOf01(event);
  if (twice.size === 0 && !lines.some((line) => line.some(isToldApart))) {
    return { lines: lines.map((line) => [...line]), twice: new Map() };
  }
  return new Twice(lines, files, makers, twice).toldApart();
}

/** What stood on a damaged line of a file of 0.1: what 0.2 numbers has a number of its own. */
const isLostOf01 = (event: PalimtexEvent): boolean =>
  isLost(event) && !isConverted(event) && !/^(w|merged)-/.test(event.streamId ?? '');

/**
 * Whether an entry was lost that the next one in its file does not follow: the two were written
 * apart, whatever their times say, in two git branches or by 0.1 from an inner folder.
 */
function isApart(line: readonly PalimtexEvent[], at: number): boolean {
  const lost = line[at]!;
  return isLostOf01(lost) && !mayBeNone(lost) && line[at + 1]?.prevHash === lost.prevHash;
}

/** Whether more than one thing was made; a PDF's reservation and its publication are one. */
function areSeveral(entries: readonly PalimtexEvent[]): boolean {
  if (entries.length < 2) return false;
  const published = entries.filter(({ type }) => type === PUBLISHED).length;
  return !(entries.length === 2 && published === 1);
}

const isOld = ({ step }: PalimtexEvent): boolean => step === undefined;
const named = ({ payload }: PalimtexEvent): Iterable<string> => idsNamedIn(payload);

/** The numbers of things that `of` finds in the entries. */
function numbersIn(
  events: readonly PalimtexEvent[],
  of: (event: PalimtexEvent) => Iterable<string>,
): Set<string> {
  const found = new Set<string>();
  for (const event of events) for (const id of of(event)) if (idKindOf(id)) found.add(id);
  return found;
}

/** Of each kind the number that is further than every other. */
function furthest(
  ids: Iterable<string>,
  isFurther: (a: number, b: number) => boolean,
): Map<IdKind, number> {
  const found = new Map<IdKind, number>();
  for (const id of ids) {
    const kind = idKindOf(id)!;
    const known = found.get(kind);
    if (known === undefined || isFurther(idNumberOf(id), known)) found.set(kind, idNumberOf(id));
  }
  return found;
}

/** The numbers that entries give, and those they name. */
interface Side {
  given: ReadonlySet<string>;
  named: ReadonlySet<string>;
}

const sideOf = (events: readonly PalimtexEvent[]): Side => ({
  given: numbersIn(events, given),
  named: numbersIn(events, named),
});

/** So far a clock can be off, and another person's entry still be about a thing made after it. */
const CLOCKS_DIFFER_MS = 60 * 60_000;

class Twice {
  private readonly byHash = new Map<string, PalimtexEvent>();
  /** The entries that follow each, and those that follow none that is there. */
  private readonly followers = new Map<string, PalimtexEvent[]>();
  private readonly first: PalimtexEvent[] = [];
  /** When the walk along the chains came to each entry, and when it had been to all after it. */
  private readonly walked = new Map<string, { from: number; to: number }>();
  /** The things of each number, the one that kept it first. */
  private readonly things = new Map<string, Thing[]>();
  /** What each entry makes, of those. */
  private readonly madeIn = new Map<string, Thing[]>();
  /** The things that have a number with a code, by it. */
  private readonly coded = new Map<string, Thing>();
  /** What a writer had read of the other files, by its entry. */
  private readonly read = new Map<string, Readonly<Record<string, string>>>();
  private readonly others = new Map<string, readonly string[]>();
  /** Entries that stand after one that 0.1 added to their file: added too, or written since. */
  private readonly sinceAdded = new Set<string>();
  private places: Map<string, Array<readonly [HistoryFile, number]>> | undefined;
  /** What stood on damaged lines, with the numbers each can have given, and whether to an added one. */
  private readonly lost = new Map<string, ReadonlyMap<string, boolean>>();
  /** Those of all that 0.1 added. */
  private added: Side | undefined;
  private sides: { added: Side; others: Side; early: ReadonlySet<string> } | undefined;
  /** Things by their number without a name part, for a code that is longer or shorter elsewhere. */
  private byNumber: Map<string, PalimtexEvent[]> | undefined;

  constructor(
    private readonly lines: readonly PalimtexEvent[][],
    private readonly files: readonly HistoryFile[],
    private readonly makers: ReadonlyMap<string, readonly PalimtexEvent[]>,
    private readonly twice: Set<string>,
  ) {
    for (const line of lines) for (const event of line) this.byHash.set(event.hash, event);
    const hasAdded = lines.some((line) => line.some((event) => this.isAdded(event)));
    for (const line of lines) {
      let isSinceAdded = false;
      for (const [index, event] of line.entries()) {
        const before = event.prevHash ? this.byHash.get(event.prevHash) : undefined;
        const followers = before && this.followers.get(before.hash);
        if (followers) followers.push(event);
        else if (before) this.followers.set(before.hash, [event]);
        else this.first.push(event);
        isSinceAdded ||= this.isAdded(event) || (hasAdded && isApart(line, index));
        if (isSinceAdded) this.sinceAdded.add(event.hash);
      }
    }
    if (twice.size > 0 || this.hasForks()) {
      for (const event of [...this.byHash.values()].filter(isLostOf01)) {
        const numbers = this.mayHaveGiven(event);
        if (numbers.size > 0) this.lost.set(event.hash, numbers);
        for (const id of numbers.keys()) twice.add(id);
      }
    }
    const alone: Thing[] = [];
    this.alongChains((event, near) => this.make(event, near, alone));
    this.publishReserved(alone);
    this.nameThem();
  }

  /** Whether anybody's file is more than one line of entries: only then was a number given twice. */
  private hasForks(): boolean {
    const isNone = (event: PalimtexEvent) => isLost(event) && mayBeNone(event);
    const begun = this.first.filter((event) => !isNone(event)).map(({ streamId }) => streamId);
    const isForked = (next: PalimtexEvent[]) => next.filter((each) => !isNone(each)).length > 1;
    return new Set(begun).size < begun.length || [...this.followers.values()].some(isForked);
  }

  /**
   * The numbers that what stood on a damaged line can have given and another thing has too, each
   * with whether that was one that 0.1 added. 0.1 gave no number twice along one chain: so it is
   * one that nothing on this chain gave, and that the entries after it name, or (where 0.1 added
   * nothing) that was the next. Of what 0.1 added, it is one that an added entry names and no added
   * thing has; and the other way round; and one left out in the numbers of what 0.1 added. And one
   * that somebody named before any that has it was made. And a suggestion that the group written
   * before it has, and none beside it is.
   */
  private mayHaveGiven(lost: PalimtexEvent): Map<string, boolean> {
    const before: PalimtexEvent[] = [];
    for (let at = this.byHash.get(lost.prevHash); at; at = this.byHash.get(at.prevHash)) {
      before.push(at);
    }
    const after = [...(this.followers.get(lost.hash) ?? [])];
    for (const event of after) after.push(...(this.followers.get(event.hash) ?? []));
    // What 0.1 added had its numbers already.
    const isOwn = ({ hash }: PalimtexEvent) => !this.sinceAdded.has(hash);
    const givenBefore = numbersIn(before.filter(isOwn), given);
    const givenAfter = numbersIn(after.filter(isOwn), given);
    const namedAfter = numbersIn(after.filter(isOld), named);
    const highest = furthest(givenBefore, (a, b) => a > b);
    const lowest = furthest(givenAfter, (a, b) => a < b);
    const { added, others, early } = (this.sides ??= this.bySide());
    const isLeftOut = this.leftOutOfAdded(lost);
    const isNext = (id: string, kind: IdKind) =>
      !mayBeNone(lost) &&
      added.given.size === 0 &&
      idNumberOf(id) > (highest.get(kind) ?? 0) &&
      idNumberOf(id) < (lowest.get(kind) ?? Infinity);

    const numbers = new Map(
      this.leftOfGroup(lost, before)
        .filter((id) => this.makers.has(id))
        .map((id) => [id, false]),
    );
    const parts = new Set([...givenBefore, ...givenAfter].map(idNamePartOf));
    for (const id of this.makers.keys()) {
      const kind = idKindOf(id);
      if (!kind || numbers.has(id)) continue;
      if (parts.size > 0 && !parts.has(idNamePartOf(id))) continue;
      const isAddedAlone = added.given.has(id) && !others.given.has(id);
      if (added.named.has(id) && !added.given.has(id)) numbers.set(id, true);
      else if ((others.named.has(id) && isAddedAlone) || early.has(id)) numbers.set(id, false);
      else if (isLeftOut(id, kind)) numbers.set(id, false);
      else if (givenBefore.has(id) || givenAfter.has(id)) continue;
      else if (namedAfter.has(id) || isNext(id, kind)) numbers.set(id, false);
    }
    return numbers;
  }

  /** What 0.1 added to a file: it wrote all of that after the same entry. */
  private addedTo(line: readonly PalimtexEvent[]): PalimtexEvent[] {
    const first = line.find((event) => this.isAdded(event));
    return line.filter((event) => first && !isLost(event) && event.prevHash === first.prevHash);
  }

  /**
   * Whether a number can be the one of an entry lost among those that 0.1 added: a project had one
   * count of each kind for everybody, so it is one that none of them has, nor names as another
   * person's.
   */
  private leftOutOfAdded(lost: PalimtexEvent): (id: string, kind: IdKind) => boolean {
    const line = this.lines.find((each) => each.includes(lost))!;
    const added = this.addedTo(line);
    const at = line.indexOf(lost);
    const isAmongThem = added.length > 0 && line.indexOf(added[0]!) <= at + 1;
    this.added ??= sideOf(this.lines.flatMap((each) => this.addedTo(each)));
    const all = this.added;
    if (all.named.size === 0 || !(isAmongThem || isApart(line, at))) return () => false;
    const countOf = (id: string) => `${idKindOf(id)} ${idNumberOf(id)}`;
    const [taken, spoken] = [all.given, all.named].map((ids) => new Set([...ids].map(countOf)));
    const last = furthest(all.named, (a, b) => a > b);
    const isBefore = (event: PalimtexEvent) => line.indexOf(event) < at;
    const [before, after] = [added.filter(isBefore), added.filter((event) => !isBefore(event))];
    const above = furthest(numbersIn(before, given), (a, b) => a > b);
    const below = furthest(numbersIn(after, given), (a, b) => a < b);
    return (id, kind) => {
      const number = idNumberOf(id);
      return (
        !taken!.has(countOf(id)) &&
        (all.named.has(id) || !spoken!.has(countOf(id))) &&
        number <= (last.get(kind) ?? 0) + 1 &&
        number > (above.get(kind) ?? 0) &&
        number < (below.get(kind) ?? Infinity)
      );
    };
  }

  /** The suggestions of the group written right before a lost entry that are not beside it. */
  private leftOfGroup(lost: PalimtexEvent, before: readonly PalimtexEvent[]): string[] {
    const isOne = ({ type }: PalimtexEvent) => type === 'revision.proposed';
    const group = before.findIndex((event) => !isOne(event));
    const { batch } = (before[group]?.payload ?? {}) as { batch?: Partial<RevisionBatch> };
    if (before[group]?.type !== 'batch.created' || !Array.isArray(batch?.revisionIds)) return [];
    const beside = before.slice(0, group);
    for (let at: PalimtexEvent | undefined = lost; at;) {
      at = this.followers.get(at.hash)?.find(isOne);
      if (at) beside.push(at);
    }
    const there = new Set(beside.flatMap(given));
    return batch.revisionIds.filter((id) => typeof id === 'string' && !there.has(id));
  }

  /**
   * The numbers given and named by what 0.1 added from an inner folder, and by the others; and
   * those named by an entry dated before all that give them.
   */
  private bySide(): NonNullable<Twice['sides']> {
    const old = [...this.byHash.values()].filter(isOld);
    const isEarly = (id: string, at: string) => {
      const makers = this.makers.get(id);
      return makers !== undefined && makers.every((maker) => at < maker.at);
    };
    const namedEarly = (event: PalimtexEvent) =>
      [...named(event)].filter((id) => isEarly(id, event.at));
    const added = old.filter((event) => this.isAdded(event));
    // Without any there is nothing to tell apart.
    const others = added.length === 0 ? [] : old.filter((event) => !this.isAdded(event));
    return { added: sideOf(added), others: sideOf(others), early: numbersIn(old, namedEarly) };
  }

  /**
   * Goes along every chain from its first entry on. `visit` is given the nearest thing of a number
   * before the entry there is on that chain, and returns those the entry itself makes.
   */
  private alongChains(
    visit: (event: PalimtexEvent, near: (id: string) => Thing | undefined) => readonly Thing[],
  ): void {
    const nearest = new Map<string, Thing[]>();
    const near = (id: string) => nearest.get(id)?.at(-1);
    let count = 0;
    const next: Array<{ event: PalimtexEvent; made?: readonly Thing[] }> = this.first
      .map((event) => ({ event }))
      .reverse();
    for (let step = next.pop(); step; step = next.pop()) {
      const { event, made } = step;
      count += 1;
      if (made) {
        // Been to all after it.
        this.walked.get(event.hash)!.to = count;
        for (const { number } of made) nearest.get(number)!.pop();
        continue;
      }
      this.walked.set(event.hash, { from: count, to: count });
      const things = visit(event, near);
      for (const thing of things) {
        const before = nearest.get(thing.number);
        if (before) before.push(thing);
        else nearest.set(thing.number, [thing]);
      }
      next.push({ event, made: things });
      const followers = this.followers.get(event.hash) ?? [];
      for (let index = followers.length - 1; index >= 0; index -= 1) {
        next.push({ event: followers[index]! });
      }
    }
  }

  private make(
    event: PalimtexEvent,
    near: (id: string) => Thing | undefined,
    alone: Thing[],
  ): readonly Thing[] {
    if (event.step !== undefined) {
      const earlier = this.read.get(event.prevHash) ?? {};
      this.read.set(event.hash, event.seen ? { ...earlier, ...event.seen } : earlier);
    }
    if (isLost(event)) {
      const things = [...(this.lost.get(event.hash) ?? [])].map(([number, isAdded]): Thing => {
        return { entry: event, isPublished: false, number, id: number, isAdded, isLost: true };
      });
      for (const thing of things) {
        this.things.set(thing.number, [...(this.things.get(thing.number) ?? []), thing]);
      }
      this.madeIn.set(event.hash, things);
      return things;
    }
    const isPublished = event.type === PUBLISHED;
    const made = given(event).flatMap((number) => {
      if (!this.twice.has(number)) return [];
      const reserved = isPublished ? near(number) : undefined;
      if (reserved) {
        reserved.isPublished = true;
        return [reserved];
      }
      const isAdded = this.isAdded(event);
      const thing: Thing = { entry: event, isPublished, number, id: number, isAdded };
      const same = this.things.get(number);
      if (same) same.push(thing);
      else this.things.set(number, [thing]);
      if (isPublished) alone.push(thing);
      return [thing];
    });
    if (made.length > 0) this.madeIn.set(event.hash, made);
    return made;
  }

  /** A PDF published in another file than its number was reserved in is that reserved one. */
  private publishReserved(alone: readonly Thing[]): void {
    for (const published of alone) {
      const things = this.things.get(published.number)!;
      const reserved = inOrderMade(things).find((thing) => !thing.isPublished && !thing.isLost);
      if (!reserved) continue;
      reserved.isPublished = true;
      things.splice(things.indexOf(published), 1);
      this.madeIn.set(published.entry.hash, [reserved]);
    }
  }

  /** The first keeps the number; each code is as long as it takes to be its own. */
  private nameThem(): void {
    const parts = new Set(this.files.map(({ name }) => /\bw-([a-z0-9]+)\.jsonl$/.exec(name)?.[1]));
    for (const id of this.makers.keys()) parts.add(idNamePartOf(id));
    const isInUse = (code: string, id: string) =>
      parts.has(code) || this.makers.has(id) || this.coded.has(id);
    for (const id of [...this.things.keys()].sort()) {
      const things = inOrderMade(this.things.get(id)!);
      this.things.set(id, things);
      if (things.length < 2) continue;
      for (const [index, thing] of things.entries()) {
        const coded = codedNumber(id, thing.entry, isInUse);
        this.coded.set(coded, thing);
        if (index > 0) thing.id = coded;
      }
      this.others.set(
        id,
        things.slice(1).map((thing) => thing.id),
      );
    }
  }

  toldApart(): ToldApart {
    const read = new Map<string, PalimtexEvent>();
    this.alongChains((event, near) => {
      const made = this.madeIn.get(event.hash) ?? [];
      if (isConverted(event)) return made;
      const unsure: Record<string, string[]> = {};
      const payload = renameIds(event.payload, (id) => {
        const meant = this.certainly(this.meantBy(event, id, made, near), id);
        if (meant.or.length > 0) unsure[meant.id] = meant.or;
        return meant.id;
      });
      if (Object.keys(unsure).length > 0) read.set(event.hash, { ...event, payload, unsure });
      else if (payload !== event.payload) read.set(event.hash, { ...event, payload });
      return made;
    });
    const lines = this.lines.map((line) => line.map((event) => read.get(event.hash) ?? event));
    return { lines, twice: this.others };
  }

  /**
   * What stood on a damaged line is never known to be what is meant: but for the group a suggestion
   * is in, which was written right before it.
   */
  private certainly(meant: Meant, id: string): Meant {
    const things = idKindOf(id) === 'batch' ? [] : (this.things.get(id) ?? []);
    if (!things.some((thing) => thing.isLost && thing.id === meant.id)) return meant;
    const others = things.map((thing) => thing.id).filter((each) => each !== meant.id);
    return { id: meant.id, or: others };
  }

  /** What an entry means by `id`. */
  private meantBy(
    event: PalimtexEvent,
    id: string,
    made: readonly Thing[],
    near: (id: string) => Thing | undefined,
  ): Meant {
    const things = this.things.get(id);
    if (!things) {
      return { id: this.makers.has(id) ? id : (this.byCode(id) ?? id), or: [] };
    }
    const own = things.length === 1 ? things[0] : made.find(({ number }) => number === id);
    if (own) return { id: own.id, or: [] };
    const nearest = near(id);
    if (event.step !== undefined) {
      const known = things.find((thing) => this.hadRead(event, thing.entry));
      if (known) return { id: known.id, or: [] };
    }
    // 0.1 shows the thing its own file ends with, and never added an inner folder's to this one.
    if (nearest && event.streamId === undefined) return { id: nearest.id, or: [] };
    return this.likeliest(event, things, nearest);
  }

  /** The likeliest of several things, and the others that nothing in the entry rules out. */
  private likeliest(event: PalimtexEvent, things: readonly Thing[], nearest?: Thing): Meant {
    const isAdded = this.isAdded(event);
    const alike = things.filter((thing) => thing.isAdded === isAdded);
    const from = alike.length > 0 ? alike : things;
    const before = from.filter(({ entry }) => entry.at <= event.at);
    const its = nearest && from.includes(nearest) ? nearest : (before.at(-1) ?? from[0]!);
    // On its own chain, before 0.1 added anything to it, there is no other.
    if (its === nearest && !this.sinceAdded.has(event.hash)) return { id: its.id, or: [] };
    const until = Date.parse(event.at) + CLOCKS_DIFFER_MS;
    const possible = isAdded ? from : things;
    const others = possible.filter(
      (thing) => thing !== its && !(Date.parse(thing.entry.at) > until),
    );
    return { id: its.id, or: others.map((thing) => thing.id) };
  }

  /**
   * Whether an entry is dated before the one it follows, as those of an inner folder are. 0.1 added
   * them to each person's file; in the shared one the chain alone says what is meant, and in a
   * converted one that is said already.
   */
  private isAdded(event: PalimtexEvent): boolean {
    if (event.streamId === undefined || isConverted(event)) return false;
    return (this.byHash.get(event.prevHash)?.at ?? '') > event.at;
  }

  /** The thing whose number and code `id` has: `C-9c1e-003`, also where it is `C003` by now. */
  private byCode(id: string): string | undefined {
    const thing = this.coded.get(id);
    if (thing) return thing.id;
    const code = idNamePartOf(id);
    const kind = idKindOf(id);
    if (!code || !isCoded(id)) return undefined;
    const key = (each: string) => `${idKindOf(each)} ${idNumberOf(each)}`;
    if (!this.byNumber) {
      this.byNumber = new Map();
      for (const [each, entries] of this.makers) {
        const same = this.byNumber.get(key(each));
        if (same) same.push(...entries);
        else this.byNumber.set(key(each), [...entries]);
      }
    }
    const maker = this.byNumber.get(key(id))?.find(({ hash }) => hash.startsWith(code));
    const its = maker && given(maker).find((each) => idKindOf(each) === kind);
    const told = maker && this.madeIn.get(maker.hash)?.find(({ number }) => number === its);
    return told?.id ?? its;
  }

  /** Whether the writer of a numbered entry had read another one, when it wrote it. */
  private hadRead(event: PalimtexEvent, other: PalimtexEvent): boolean {
    if (other.streamId === event.streamId) return this.isBefore(other, event);
    const read = this.read.get(event.hash) ?? {};
    // Where it stood nobody can look up: anything after it, or as many entries, tell of it.
    if (isLost(other)) {
      return this.files.some(({ name, entries, damaged }) => {
        const mark = read[name];
        const line = damaged?.find(({ hash, after }) => {
          return hash === other.hash || entries[after]?.prevHash === other.hash;
        });
        return mark !== undefined && line !== undefined && markedCount(mark) > line.after;
      });
    }
    const marks = Object.values(read).flatMap((mark) => markedHash(mark) ?? []);
    /** Read in the file of 0.1 it was converted from: that one, or a later entry there. */
    const isReadBefore = ({ actor, legacyHash }: PalimtexEvent) =>
      actor.fromComputer === other.actor.fromComputer &&
      marks.some((mark) => legacyHash?.startsWith(mark));
    return this.placesOf(other).some(([{ name, entries, damaged }, at]) => {
      if (isConverted(other) && entries.slice(at).some(isReadBefore)) return true;
      const last = read[name] && lastRead(read[name], entries, damaged);
      if (!last) return false;
      // With more before it than there were, the lines of another git branch are among them.
      return last.isAsItWas ? at <= last.at : this.isBefore(other, entries[last.at]!);
    });
  }

  /** The files a thing's first entry is in, and where. */
  private placesOf({ hash }: PalimtexEvent): Array<readonly [HistoryFile, number]> {
    if (!this.places) {
      this.places = new Map(
        [...this.things.values()].flat().map(({ entry }) => [entry.hash, []] as const),
      );
      for (const file of this.files) {
        for (const [at, entry] of file.entries.entries()) {
          this.places.get(entry.hash)?.push([file, at]);
        }
      }
    }
    return this.places.get(hash) ?? [];
  }

  /** Whether one entry comes before another along its chain. */
  private isBefore(earlier: PalimtexEvent, later: PalimtexEvent): boolean {
    const [a, b] = [this.walked.get(earlier.hash), this.walked.get(later.hash)];
    return a !== undefined && b !== undefined && a.from <= b.from && b.to <= a.to;
  }
}

/** As they were made; what was converted has its number for good. */
const inOrderMade = (things: readonly Thing[]): Thing[] =>
  [...things].sort(
    (a, b) =>
      Number(isConverted(b.entry)) - Number(isConverted(a.entry)) ||
      (a.entry.at === b.entry.at
        ? a.entry.hash < b.entry.hash
          ? -1
          : 1
        : a.entry.at < b.entry.at
          ? -1
          : 1),
  );

function codedNumber(
  id: string,
  { hash }: PalimtexEvent,
  isInUse: (code: string, id: string) => boolean,
): string {
  for (let length = CODE; ; length += 1) {
    const code = hash.slice(0, length);
    const coded = formatId(idKindOf(id)!, idNumberOf(id), code);
    if (length >= hash.length || !isInUse(code, coded)) return coded;
  }
}
