/**
 * Browser-safe: what people and agents are told where versions before 0.2 gave several things one
 * number and nothing in an entry says which of them it is about (`events/twice.ts`).
 */
import { listed } from '../util/format.js';
import type { UnplacedEntry } from './types.js';

const DID: Record<string, string> = {
  'revision.accepted': 'accepted',
  'revision.rejected': 'rejected',
  'revision.closed': 'closed',
  'revision.superseded': 'replaced',
  'comment.edited': 'changed the words of',
  'comment.reply_edited': 'changed a reply on',
  'comment.reopened': 'reopened',
  'comment.superseded': 'replaced',
  'comment.deleted': 'deleted',
  'comment.todo_set': 'made a to-do of',
};
const STATUS: Record<string, string> = { resolved: 'resolved', reopened: 'reopened' };

/** "or Ann · 4": the others a thing can be told from only by their names. */
const orOthers = (ids: readonly string[], nameOf: (id: string) => string): string =>
  ids.map((id) => `or ${nameOf(id)}`).join(' ');

/**
 * What somebody did, after their name, on the card of the thing `id`: `accepted this suggestion or
 * Ann · 4. …`. `nameOf`: what a number is called on screen.
 */
export function describeUnplaced(
  { what, status, mayBe, text }: Pick<UnplacedEntry, 'what' | 'status' | 'mayBe' | 'text'>,
  id: string,
  nameOf: (id: string) => string,
): string {
  const did = DID[what] ?? STATUS[status ?? ''] ?? 'changed';
  const kind = what.startsWith('revision.') ? 'suggestion' : 'comment';
  const isOne = mayBe.includes(id);
  const which = isOne
    ? `this ${kind} ${orOthers(
        mayBe.filter((each) => each !== id),
        nameOf,
      )}`
    : listed(mayBe.map(nameOf)).replace(/ and ([^,]+)$/, ' or $1');
  const words = what === 'comment.edited' && text ? ` (“${text}”)` : '';
  return `${did} ${which}${words}. They had the same number, and nothing says which one was meant, so nothing was changed.`;
}

/** What stands under a reply that may be on another comment: `On this comment or Ann · 4. …`. */
export const describeMayBeOn = (
  mayBeOn: readonly string[],
  nameOf: (id: string) => string,
): string =>
  `On this comment ${orOthers(mayBeOn, nameOf)}. They had the same number, and nothing says which one was meant.`;
