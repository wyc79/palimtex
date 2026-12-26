import type { Command } from 'commander';
import {
  type NumberMeaning,
  type ProjectedState,
  ReviewError,
  idKindOf,
  listed,
  meaningsOf,
  readCurrentState,
  thingsCalled,
  whySeveral,
} from '@palimtex/core';

/**
 * The numbers a command was given (`C001`, `papers/a:C001`), after PalimTeX folders were merged into
 * the project: one from before a merge can mean two things. A command that reads takes it for the
 * project's own and says so in its answer; one that writes does nothing until it is told which.
 *
 * What a person reads on a card (`Ann · 12`) stands for its number too, where only one thing is
 * called so; the answer says which was taken.
 */

/** Commands that write nothing. Any other refuses a number that can mean two things. */
const READS = new Set([
  ...['comments list', 'comments get', 'comments thread', 'comments pictures', 'requests show'],
  ...['revisions list', 'revisions show', 'batch show', 'session status'],
  ...['history get', 'context', 'verify', 'pdf info', 'pdf context', 'kept-texts show'],
]);
/** Arguments, and options, that are the number of a comment, a suggestion and the like. */
const ARGUMENTS = new Set(['id', 'ids', 'revisionId', 'buildId']);
const OPTIONS = new Set([
  ...['round', 'comment', 'batch', 'revisions', 'replaces', 'supersedes', 'id', 'force'],
  ...['fromBuild', 'fromVersion', 'against', 'redlineAgainst'],
]);
/** Options where a name is a checkpoint's own, or a day. */
const BY_NAME = new Set(['fromVersion', 'against', 'redlineAgainst']);
/** `Ann · 12`, `Ann 12`, `PDF 42`, `Ann · 12 (k7qm)`: words and a number. */
const LIKE_A_NAME = /\S\s*[\s·]\s*\d+(?:\s*\([^()]+\))?$/;

/** An option whose text lists several, with commas: `--replaces <ids>`. */
const LISTS = /<ids>$/;

/** A command as it is typed, without `palimtex`: `revisions accept`. */
function typedName(command: Command): string {
  const names: string[] = [];
  for (let at: Command | null = command; at?.parent; at = at.parent) names.unshift(at.name());
  return names.join(' ');
}

/** A number that can mean two things, and what they are. */
type Doubt = [given: string, meanings: readonly NumberMeaning[]];

const named = (meanings: readonly NumberMeaning[]): string =>
  listed(meanings.map(({ what, name }) => `${what} (write ${name})`));

export class GivenNumbers {
  /** What is said in the command's answer. */
  readonly notes: string[] = [];
  private state?: ProjectedState;
  private reads = false;
  private readonly doubtful = new Map<Doubt[0], Doubt[1]>();

  constructor(private readonly root: string) {}

  private meanings(given: string): NumberMeaning[] | undefined {
    // The history is read only when a number is given at all.
    if (!idKindOf(given.slice(given.lastIndexOf(':') + 1))) return undefined;
    this.state ??= readCurrentState(this.root);
    return meaningsOf(this.state, given);
  }

  /** The number of what a card calls `given`; undefined for text that is nothing like that. */
  private called(given: string): string | undefined {
    if (!LIKE_A_NAME.test(given)) return undefined;
    this.state ??= readCurrentState(this.root);
    const found = thingsCalled(this.state, given);
    const [one, ...others] = found;
    if (one && others.length === 0) {
      this.notes.push(`“${given}” was taken for ${one.id}, ${one.what}.`);
      return one.id;
    }
    const how =
      'Commands take the whole number, such as C-k7qm-012: click the name on its card to copy it.';
    throw new ReviewError(
      one ? 'AMBIGUOUS_NUMBER' : 'NUMBER_NOT_FOUND',
      one
        ? `“${given}” can mean ${found.length} things: ${named(found)}. Nothing was done: say which.`
        : `Nothing in this paper is called “${given}”. ${how}`,
    );
  }

  /** The number now of what is meant by `given`; any other text as it is. */
  private now(given: string, isName = false): string {
    const meanings = this.meanings(given);
    if (!meanings) return (isName ? undefined : this.called(given)) ?? given;
    const [first, ...others] = meanings as [NumberMeaning, ...NumberMeaning[]];
    if (others.length > 0 && !this.doubtful.has(given)) {
      this.doubtful.set(given, meanings);
      if (this.reads) {
        this.notes.push(
          `${given} was taken for ${named([first])}. It can also mean ${named(others)}.`,
        );
      }
    }
    return first.id;
  }

  /** A number, or each of a list; anything else stays as it is. */
  all<T>(given: T, isName = false): T {
    if (typeof given === 'string') return this.now(given, isName) as T;
    return Array.isArray(given) ? (given.map((item) => this.all(item, isName)) as T) : given;
  }

  /** The same for a text that lists them with commas; a folder's name may have one too. */
  private inText(given: string): string {
    const parts = given.split(',');
    const numbers: string[] = [];
    while (parts.length > 0) {
      let count = parts.length;
      const text = () => parts.slice(0, count).join(',').trim();
      while (count > 1 && !this.meanings(text())) count -= 1;
      numbers.push(this.now(text()));
      parts.splice(0, count);
    }
    return numbers.join(',');
  }

  /** The numbers among a command's arguments and options, replaced where they are. */
  replaceIn(command: Command): void {
    this.reads = READS.has(typedName(command));
    command.processedArgs = command.processedArgs.map((given: unknown, index) =>
      ARGUMENTS.has(command.registeredArguments[index]!.name()) ? this.all(given) : given,
    );
    for (const option of command.options) {
      const name = option.attributeName();
      if (command.getOptionValueSource(name) !== 'cli' || !OPTIONS.has(name)) continue;
      const given: unknown = command.getOptionValue(name);
      const isText = typeof given === 'string' && LISTS.test(option.flags);
      const now = isText ? this.inText(given) : this.all(given, BY_NAME.has(name));
      command.setOptionValueWithSource(name, now, 'cli');
    }
    this.settle();
  }

  /** Nothing is written while a number that was given can mean two things. */
  settle(): void {
    if (this.reads || this.doubtful.size === 0) return;
    const [[given, meanings], ...others] = [...this.doubtful] as [Doubt, ...Doubt[]];
    const count = meanings.length === 2 ? 'two' : meanings.length;
    throw new ReviewError(
      'AMBIGUOUS_NUMBER',
      [
        `${given} can mean ${count} things ${whySeveral(this.state!, given)}: ${named(meanings)}.`,
        ...others.map(([other, what]) => `${other} can mean ${named(what)}.`),
        'Nothing was done: say which.',
      ].join(' '),
    );
  }
}
