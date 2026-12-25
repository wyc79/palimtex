import type { Command } from 'commander';
import {
  type NumberMeaning,
  type ProjectedState,
  ReviewError,
  idKindOf,
  listed,
  meaningsOf,
  readCurrentState,
} from '@palimtex/core';

/**
 * The numbers a command was given (`C001`, `papers/a:C001`), after PalimTeX folders were merged into
 * the project: one from before a merge can mean two things. A command that reads or adds takes it
 * for the project's own and says so in its answer; one that decides or removes does nothing until
 * it is told which.
 */

/** Commands that decide something or take it away, by their names. */
const DECIDES = new Set([
  ...['revisions accept', 'revisions reject', 'revisions close', 'revisions restore'],
  ...['batch accept', 'comments resolve', 'checkpoint delete', 'session discard'],
  ...['round complete', 'requests done'],
]);
/** The same for what one option of a command does. */
const DECIDING_OPTIONS: Record<string, string> = {
  'revisions propose': 'replaces',
  'pdf archive cleanup': 'force',
};
/** Options that take numbers of comments, suggestions and the like. */
const NUMBER_OPTIONS = new Set([
  ...['round', 'comment', 'batch', 'revisions', 'replaces', 'supersedes', 'id', 'force'],
  ...['fromBuild', 'fromVersion', 'against', 'redlineAgainst'],
]);

/** A command as it is typed, without `palimtex`: `revisions accept`. */
function typedName(command: Command): string {
  const names: string[] = [];
  for (let at: Command | null = command; at?.parent; at = at.parent) names.unshift(at.name());
  return names.join(' ');
}

const named = (meanings: readonly NumberMeaning[]): string =>
  listed(meanings.map(({ what, name }) => `${what} (write ${name})`));

export class GivenNumbers {
  /** What is said in the command's answer. */
  readonly notes: string[] = [];
  private state?: ProjectedState;

  constructor(private readonly root: string) {}

  /** The number now of what is meant by `given`; any other text as it is. */
  now(given: string, decides = false): string {
    // The history is read only when a number is given at all.
    if (!idKindOf(given.slice(given.lastIndexOf(':') + 1))) return given;
    this.state ??= readCurrentState(this.root);
    const meanings = meaningsOf(this.state, given);
    if (!meanings) return given;
    const [first, ...others] = meanings as [NumberMeaning, ...NumberMeaning[]];
    if (others.length > 0) {
      if (decides) {
        throw new ReviewError(
          'AMBIGUOUS_NUMBER',
          `${given} can mean ${meanings.length === 2 ? 'two' : meanings.length} things since a PalimTeX folder was merged into this project: ${named(meanings)}. Nothing was done: say which.`,
        );
      }
      const note = `${given} was taken for ${first.what}. It can also mean ${named(others)}.`;
      if (!this.notes.includes(note)) this.notes.push(note);
    }
    return first.id;
  }

  /** Every number in a list, or in a text that lists them with commas. */
  all<T>(given: T, decides = false): T {
    if (typeof given === 'string') {
      return given
        .split(',')
        .map((text) => this.now(text.trim(), decides) || text)
        .join(',') as T;
    }
    return Array.isArray(given) ? (given.map((item) => this.all(item, decides)) as T) : given;
  }

  /** The numbers among a command's arguments and options, replaced where they are. */
  replaceIn(command: Command): void {
    const typed = typedName(command);
    const decides = DECIDES.has(typed);
    command.processedArgs = command.processedArgs.map((given: unknown) => this.all(given, decides));
    for (const [name, value] of Object.entries(command.opts())) {
      if (command.getOptionValueSource(name) !== 'cli' || !NUMBER_OPTIONS.has(name)) continue;
      command.setOptionValue(name, this.all(value, decides || DECIDING_OPTIONS[typed] === name));
    }
  }
}
