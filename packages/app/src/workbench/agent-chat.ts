/**
 * How a conversation with the agent is laid out (no DOM, tested): what it did one after another
 * while only looking is one line that opens, and what it left for the person (a suggestion, a
 * reply, a note remembered) stands on its own.
 */
import { NO_HELPERS, SAME_MODEL, type AgentItem, type AgentStateDto } from '../shared/agent.js';

export type AgentStep = Extract<AgentItem, { kind: 'step' }>;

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
  return 'Thinking';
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
