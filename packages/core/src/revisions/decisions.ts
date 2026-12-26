/**
 * Who may settle a suggestion (accept, reject, or close one already applied) and how a decision
 * reads (KF D24). Browser-safe (re-exported by `@palimtex/core/browser`): no `node:` imports. The
 * project's own setting (`review.delegatedDecisions`) is read by `assertMayDecide`.
 */
import type { EventActor } from '../events/index.js';
import type { DelegatedDecisionRule } from '../project/index.js';
import type { RevisionDecision } from './types.js';

export type DecisionAction = 'accept' | 'reject' | 'close' | 'put-back';

const DECIDES: Record<DecisionAction, string> = {
  accept: 'accept suggestions',
  reject: 'reject suggestions',
  close: 'close suggestions',
  'put-back': 'put a kept text back into its file',
};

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
  const verb = DECIDES[action];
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

/** How a person lets agents decide again. */
const TURN_ON =
  'To let agents decide again, a person chooses Allowed under Agents’ Decisions in PalimTeX’s Settings, or writes "review": { "delegatedDecisions": "allowed" } in palimtex/config.json.';

/** What is wrong with the settings, and what makes agents decide again. */
const RULE_PROBLEMS = {
  unreadable: [
    'its settings cannot be read (palimtex/config.json)',
    'Agents may again once the file can be read, if it allows them.',
  ],
  damaged: [
    'its settings are damaged or cut short (palimtex/config.json)',
    'Agents may again once a whole copy of the file is back, if it allows them.',
  ],
  gone: [
    'its settings are gone (palimtex/config.json)',
    'Agents may again once the file is back, if it allows them.',
  ],
  'not-understood': [
    'its settings (palimtex/config.json) say it in a form PalimTeX does not know',
    `The form is "review": { "delegatedDecisions": "off" }, and agents decide nothing. ${TURN_ON}`,
  ],
  older: [
    'its settings said "off" before and now say nothing, as an older copy does (palimtex/config.json)',
    TURN_ON,
  ],
} as const;

/**
 * Why an agent may not decide for `person` under the paper's rule (code and message), or undefined
 * when it may.
 */
export function decisionRuleProblem(
  { rule, found }: { rule: DelegatedDecisionRule; found?: string },
  person: string,
): { code: string; message: string } | undefined {
  if (rule === 'allowed') return undefined;
  const decides = `${person} decides in the review sidebar, or with --human-confirm.`;
  if (rule === 'off') {
    return {
      code: 'DELEGATED_DECISIONS_OFF',
      message: `This project has turned off decisions agents make on a person's behalf (review.delegatedDecisions is "off" in palimtex/config.json): ${decides} If nobody turned them off, PalimTeX did when it made lost settings again, or merged a folder whose settings did not tell. ${TURN_ON}`,
    };
  }
  const [wrong, next] = RULE_PROBLEMS[rule];
  return {
    code: 'DELEGATED_DECISIONS_UNKNOWN',
    message: `It cannot be told whether agents may decide in this paper: ${wrong}${found ? ` (${found})` : ''}. Nothing was changed: ${decides} ${next}`,
  };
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
