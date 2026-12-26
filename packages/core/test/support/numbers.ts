/**
 * For tests that name a paper's things by their numbers: a number has the code of the computer's
 * history file in it, drawn at random (`C-k7qm-012`). Here it is written without (`C012`, as
 * versions before 0.2 gave it), and found again by that. Comments and suggestions are counted
 * together. Used by the cli and extension tests too.
 */
import { readEvents } from '@palimtex/core';
import {
  type IdKind,
  formatId,
  idKindOf,
  idNamePartOf,
  idNumberOf,
  idsNamedIn,
} from '../../src/events/ids.js';
import { given } from '../../src/events/twice.js';

const CODED =
  /(?<![\w-])(C|R|REV|BATCH|ANC|SES|BLD|CKP|SEND)-(?=[a-z0-9]*[a-z])[a-z0-9]{4}-(\d{3,})/g;

/** A text with each number in it written without its code. */
export const plain = (text: string): string =>
  text.replace(CODED, (_id, kind: string, number: string) =>
    kind.length === 1 ? `${kind}${number}` : `${kind}-${number}`,
  );

/** The same in every text of a value, names of fields too. */
export const plainIds = <T>(value: T): T => JSON.parse(plain(JSON.stringify(value))) as T;

/** The whole number of a thing in this paper that is `number` without its code; else as given. */
export function full(root: string, number: string): string {
  if (!idKindOf(number)) return number;
  const ids = new Set<string>();
  for (const { payload } of readEvents(root).events) idsNamedIn(payload, ids);
  if (ids.has(number)) return number;
  const found = [...ids].filter((id) => plain(id) === number);
  if (found.length > 1) throw new Error(`${number} is several: ${found.join(', ')}`);
  return found[0] ?? number;
}

/** The whole numbers of this paper's things, those of one kind in the order it got them. */
function inOrder(root: string): Map<IdKind, string[]> {
  const all = new Map<IdKind, string[]>();
  for (const id of new Set(readEvents(root).events.flatMap((event) => given(event)))) {
    const kind = idKindOf(id)!;
    all.set(kind, [...(all.get(kind) ?? []), id]);
  }
  return all;
}

/** The whole number of the n-th thing of its kind (`REV-002`: the second suggestion made). */
export function nth(root: string, number: string): string {
  const kind = idNamePartOf(number) ? undefined : idKindOf(number);
  return (kind && inOrder(root).get(kind)?.[idNumberOf(number) - 1]) ?? number;
}

const ANY = /(?<![\w-])(?:C|R|REV|BATCH|ANC|SES|BLD|CKP|SEND)-?(?:[a-z0-9]{4}-)?\d{3,}(?![\w-])/g;

/** A text that names things as {@link nth} does, with their whole numbers. */
export const named = (root: string, text: string): string =>
  text.replace(ANY, (number) => nth(root, number));

/** The other way round: a text with whole numbers in it, naming each as the n-th of its kind. */
export function short(root: string, text: string): string {
  const all = inOrder(root);
  return text.replace(ANY, (id) => {
    const kind = idKindOf(id);
    const at = kind ? (all.get(kind) ?? []).indexOf(id) : -1;
    return at < 0 ? id : formatId(kind!, at + 1);
  });
}
