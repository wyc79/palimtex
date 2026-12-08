/**
 * Who may settle a suggestion (accept, reject, or close one already applied) and how a decision
 * reads (KF D24). Browser-safe (re-exported by `@palimtex/core/browser`): no `node:` imports. The
 * project's own setting (`review.delegatedDecisions`) is checked by `assertMayDecide`.
 */
import type { EventActor } from '../events/index.js';
import type { RevisionDecision } from './types.js';

export type DecisionAction = 'accept' | 'reject' | 'close';

/** An agent acting on a person's request: the person named, their words quoted. */
export function isDelegatedActor(actor: EventActor): boolean {
  return (
    actor.kind === 'agent' &&
    Boolean(actor.onBehalfOf?.trim()) &&
    Boolean(actor.instruction?.trim())
  );
}

const DELEGATION_FLAGS = '--on-behalf-of <person> --instruction "<their words, quoted exactly>"';

/**
 * Why `actor` may not settle a suggestion (code and message), or undefined when it may: a person
 * deciding for themselves, or an agent naming the person who asked and quoting the request.
 */
export function decisionActorProblem(
  actor: EventActor,
  action: DecisionAction,
): { code: string; message: string } | undefined {
  const verb = action === 'close' ? 'close suggestions' : `${action} suggestions`;
  if (actor.kind === 'human') {
    return actor.onBehalfOf !== undefined || actor.instruction !== undefined
      ? {
          code: 'INVALID_DELEGATION',
          message:
            'A person decides for themselves: --on-behalf-of and --instruction go with --actor-kind agent.',
        }
      : undefined;
  }
  const person = actor.onBehalfOf?.trim();
  const words = actor.instruction?.trim();
  if (actor.kind !== 'agent' || (!person && !words)) {
    return {
      code: 'HUMAN_APPROVAL_REQUIRED',
      message: `Only a person can ${verb}, or an agent the person asked to in so many words: pass --actor-kind agent ${DELEGATION_FLAGS}.`,
    };
  }
  if (!person) {
    return {
      code: 'DELEGATION_PERSON_REQUIRED',
      message: `An agent can ${verb} only on a person's instruction: name the person with --on-behalf-of <person>.`,
    };
  }
  if (!words) {
    return {
      code: 'DELEGATION_INSTRUCTION_REQUIRED',
      message: `An agent can ${verb} only on a person's instruction: quote what ${person} asked, exactly, with --instruction "<their words>".`,
    };
  }
  return undefined;
}

/** `alice`, `claude (agent)`, or `claude on behalf of alice: "accept the rest directly"`. */
export function describeActor(actor: EventActor): string {
  if (isDelegatedActor(actor)) {
    return `${actor.name} on behalf of ${actor.onBehalfOf!.trim()}: "${actor.instruction!.trim()}"`;
  }
  return actor.kind === 'human' ? actor.name : `${actor.name} (${actor.kind})`;
}

const OUTCOME_WORDS: Record<RevisionDecision['outcome'], string> = {
  accepted: 'accepted',
  rejected: 'rejected',
  superseded: 'superseded',
  closed_as_applied: 'closed as already applied',
};

/**
 * A decision as people read it: `accepted by alice`, `rejected by alice: Keep it`, or
 * `accepted by claude on behalf of alice: "accept the rest directly"`.
 */
export function describeDecision(decision: RevisionDecision): string {
  const said = `${OUTCOME_WORDS[decision.outcome]} by ${describeActor(decision.actor)}`;
  if (!decision.reason) return said;
  return `${said}${isDelegatedActor(decision.actor) ? ';' : ':'} ${decision.reason}`;
}
