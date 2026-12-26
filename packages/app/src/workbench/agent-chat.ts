/**
 * How a conversation with the agent is laid out (no DOM, tested): what it did one after another
 * while only looking is one line that opens, and what it left for the person (a suggestion, a
 * reply, a note remembered) stands on its own.
 */
import {
  NO_HELPERS,
  RUN_EVERYTHING,
  SAME_MODEL,
  type AgentAllowedRuns,
  type AgentAlways,
  type AgentConversationDto,
  type AgentItem,
  type AgentSessionState,
  type AgentStateDto,
} from '../shared/agent.js';
import { dayLabel } from './labels.js';

export type AgentStep = Extract<AgentItem, { kind: 'step' }>;
export type AgentAsk = Extract<AgentItem, { kind: 'ask' }>;

export type ChatBlock =
  | { kind: 'item'; key: string; item: AgentItem }
  | { kind: 'looked'; key: string; steps: AgentStep[] };

export function chatBlocks(items: readonly AgentItem[]): ChatBlock[] {
  const blocks: ChatBlock[] = [];
  for (const item of items) {
    const last = blocks.at(-1);
    if (item.kind !== 'step' || item.notable) blocks.push({ kind: 'item', key: item.id, item });
    else if (last?.kind === 'looked') last.steps.push(item);
    else blocks.push({ kind: 'looked', key: item.id, steps: [item] });
  }
  return blocks;
}

/** An answer is typed out a word at a time this fast (ms a word), or faster to end within `TYPED_MS`. */
const MS_A_WORD = 30;
const TYPED_MS = 1000;

/**
 * How much of an answer is shown `ms` after it came (KF D114): whole words, as if typed. The
 * answer is all there and checked already: this is only how it appears.
 */
export function typedUpTo(text: string, ms: number): number {
  const words = [...text.matchAll(/\S+\s*/g)];
  const pace = Math.min(MS_A_WORD, TYPED_MS / Math.max(1, words.length));
  const shown = Math.floor(ms / pace);
  if (shown >= words.length) return text.length;
  return words[shown]!.index;
}

/** The one line for things looked at: the one under way, else the first and how many more. */
export function lookedLine(steps: readonly AgentStep[]): string {
  const running = steps.find((step) => step.state === 'running');
  if (running) return running.text;
  const [first] = steps;
  if (!first) return '';
  return steps.length === 1 ? first.text : `${first.text} and ${steps.length - 1} more`;
}

/** What a run is doing when the last thing in the conversation does not show it. */
export function workingLine(state: AgentStateDto): string | undefined {
  if (!state.running) return undefined;
  if (state.status) return state.status;
  const last = state.items.at(-1);
  if (last?.kind === 'step' && last.state === 'running') return undefined;
  if (last?.kind === 'ask' && (last.state === 'asking' || last.state === 'running'))
    return undefined;
  return 'Thinking';
}

/** Where Send to Agent goes, by name, on the Sessions page; it is chosen in Settings (KF D128). */
export function sendsTo({ sendTo, rounds }: AgentStateDto): string {
  if (sendTo === 'terminal') return 'Goes to an agent in the Terminal.';
  return `Goes to PalimTeX’s agent, in ${rounds === 'new' ? 'a new session each time' : 'the session you have open'}.`;
}

const ASK_TITLES: Record<AgentAsk['what'], Record<AgentAsk['state'], string>> = {
  run: {
    asking: 'Run this on your computer?',
    running: 'Running',
    done: 'Ran',
    failed: 'Ran, with an error',
    stopped: 'Stopped',
    no: 'Not run',
  },
  skill: {
    asking: 'Install this skill?',
    running: 'Installing',
    done: 'Installed',
    failed: 'Not installed',
    stopped: 'Not installed',
    no: 'Not installed',
  },
};

export const askTitle = ({ what, state, allowed }: AgentAsk): string =>
  allowed && (state === 'running' || state === 'done')
    ? `${ASK_TITLES[what][state]} without asking`
    : ASK_TITLES[what][state];

/** What a yes to this run can allow from then on (KF D104). */
export function alwaysChoices({ similar }: AgentAsk): { id: AgentAlways; label: string }[] {
  return [
    { id: 'similar', label: similar ? `Always run ${similar}` : 'Always run this command' },
    { id: 'everything', label: RUN_EVERYTHING },
  ];
}

/** What is allowed, above the message box for as long as it is. */
export function allowedLabel({ everything, runs }: AgentAllowedRuns): string | undefined {
  if (everything) return 'Runs everything without asking';
  if (runs.length > 1) return `Runs ${runs.length} commands without asking`;
  return runs[0] && `Runs ${runs[0].name} without asking`;
}

/** Taking it back, one at a time or all at once; without an id, all. */
export function askAgainChoices({
  everything,
  runs,
}: AgentAllowedRuns): { id?: string; label: string }[] {
  const single = everything || runs.length < 2 ? [] : runs;
  return [
    ...single.map(({ id, name }) => ({ id, label: `Ask again before ${name}` })),
    { label: 'Ask before every run' },
  ];
}

export interface DiffLine {
  kind: 'added' | 'removed' | 'same' | 'gap';
  text: string;
}

/** A unified diff as lines to show; the names at its top are left out, its ranges are gaps. */
export function diffLines(diff: string): DiffLine[] {
  const lines: DiffLine[] = [];
  let inside = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('Index: ') || (!inside && !line.startsWith('@@'))) {
      inside = false;
      continue;
    }
    if (line.startsWith('@@')) {
      if (lines.length > 0) lines.push({ kind: 'gap', text: '' });
      inside = true;
    } else if (line && !line.startsWith('\\')) {
      const kind = line[0] === '+' ? 'added' : line[0] === '-' ? 'removed' : 'same';
      lines.push({ kind, text: line.slice(1) });
    }
  }
  return lines;
}

const SESSION_STATES: Record<AgentSessionState, string> = {
  working: 'Working',
  asking: 'Waiting for your answer',
  waiting: 'Not sent yet',
  finished: 'Finished',
  failed: 'Stopped by a problem',
};

/** What a session is doing, when there is something to say. */
export const sessionState = ({ state }: AgentConversationDto): string | undefined =>
  state && SESSION_STATES[state];

/** A session's second line: from when it is, and what it is doing. */
export function sessionLine(session: AgentConversationDto, here: boolean): string {
  return [
    dayLabel(new Date(session.startedAt)),
    here ? 'Open now' : undefined,
    sessionState(session),
  ]
    .filter(Boolean)
    .join('  ·  ');
}

/** Sessions that worked before and do not any more: something ended. */
export function endedSince(before: AgentStateDto | undefined, now: AgentStateDto): boolean {
  const working = new Set(atWork(now));
  return before !== undefined && atWork(before).some((id) => !working.has(id));
}

/** A session that did not wait for the person's answer before and does now. */
export function askingSince(before: AgentStateDto | undefined, now: AgentStateDto): boolean {
  const asking = (state: AgentStateDto) =>
    [state.conversation, ...state.others].filter((session) => session.state === 'asking');
  const known = new Set(before && asking(before).map(({ id }) => id));
  return asking(now).some(({ id }) => !known.has(id));
}

/** The sessions at work, the one in view too. */
export function atWork(state: AgentStateDto): string[] {
  return [
    ...(state.running ? [state.conversation.id] : []),
    ...state.others
      .filter((other) => other.state === 'working' || other.state === 'asking')
      .map((other) => other.id),
  ];
}

/** A model's name as the person knows it. */
export function modelName(state: AgentStateDto, id: string | undefined): string {
  const model = state.models.find((candidate) => candidate.id === id);
  return model?.name ?? (id ? id.slice(id.indexOf('/') + 1) : 'No model');
}

/** The sub-agents' model in words. */
export function helperName(state: AgentStateDto): string {
  if (state.helper === SAME_MODEL) return 'same model';
  if (state.helper === NO_HELPERS) return 'off';
  return modelName(state, state.helper);
}

/** The composer's button: the agent's model, and the sub-agents' when it is another. */
export function modelsLabel(state: AgentStateDto): string {
  const main = modelName(state, state.model);
  return state.helper === SAME_MODEL || state.helper === NO_HELPERS || state.helper === state.model
    ? main
    : `${main} + ${modelName(state, state.helper)}`;
}
