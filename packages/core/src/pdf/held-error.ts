import type { EventActor } from '../events/index.js';
import { EXIT_CODES, type ExitCode } from '../index.js';

/** Why something was not done with what cleanups removed, in plain words. */
export class HeldError extends Error {
  readonly exitCode: ExitCode = EXIT_CODES.VALIDATION;

  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'HeldError';
  }
}

/** Deleting for good, and going on without a part of the records, are for people only. */
export function requirePerson(actor: EventActor, what: string): void {
  if (actor.kind !== 'human') throw new HeldError('HELD_HUMAN_ONLY', `Only a person may ${what}.`);
}
