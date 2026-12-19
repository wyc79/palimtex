/**
 * Sub-agents: the main agent hands a reading job to another model (one that costs less, or that
 * the person has plenty of), which looks through the paper and answers it alone. A sub-agent has
 * the main agent's tools for looking and none that suggest, comment or remember, so everything
 * in the review is still the main agent's own work; it starts afresh and is gone once it has
 * answered.
 */
import { errorMessage, plural } from '@palimtex/core';
import type { AgentEngine, AgentTool, EngineSession } from './engine.js';
import { HELPER_INSTRUCTIONS } from './prompt.js';

/** Jobs handed over at once. */
const MAX_JOBS = 4;

export interface HelperOptions {
  engine: AgentEngine;
  /** The sub-agents' model as it is chosen now, and its name for the person. */
  model(): Promise<{ id: string; name: string }>;
  /** The main agent's tools; a sub-agent gets those that only look. */
  tools: readonly AgentTool[];
  /** The person's instructions and the paper's memory. */
  added(): string;
}

export function createDelegateTool(options: HelperOptions): AgentTool {
  const looking = options.tools.filter((tool) => !tool.notable);

  async function answer(job: string, model: string, signal: AbortSignal): Promise<string> {
    let session: EngineSession | undefined;
    const stop = () => void session?.stop();
    signal.addEventListener('abort', stop);
    try {
      session = await options.engine.open({
        model,
        tools: looking,
        instructions: () => ({ base: HELPER_INSTRUCTIONS, added: options.added() }),
        keep: false,
      });
      let said = '';
      const end = signal.aborted
        ? { outcome: 'stopped' as const }
        : await session.run(job, (event) => {
            // What it says before its next look at the paper is not its answer.
            if (event.type === 'stepStart') said = '';
            else if (event.type === 'text') said += event.delta;
          });
      if (end.outcome === 'stopped') throw new Error('Stopped.');
      if (end.outcome === 'failed') throw new Error(end.problem ?? 'It gave no answer.');
      if (!said.trim()) throw new Error('It gave no answer.');
      return said.trim();
    } finally {
      signal.removeEventListener('abort', stop);
      session?.close();
    }
  }

  return {
    name: 'delegate',
    notable: true,
    description:
      'Hand long reading to sub-agents, which work side by side and answer in text: going through the whole paper for one question, comparing many places, checking every citation of a kind. They can read and search the paper and the review, and change nothing. They know nothing of this conversation, so say in each job everything it needs and what to answer with (files, line numbers, exact words). Check what matters yourself before you build on it. Not for what you can look up in a call or two.',
    parameters: {
      type: 'object',
      properties: {
        jobs: {
          type: 'array',
          minItems: 1,
          maxItems: MAX_JOBS,
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'A few words for the person' },
              job: { type: 'string', description: 'The whole job, for someone who knows nothing' },
            },
            required: ['title', 'job'],
            additionalProperties: false,
          },
        },
      },
      required: ['jobs'],
      additionalProperties: false,
    },
    doing: (args) => `Sub-agent: ${titles(args)}`,
    async run(args, signal) {
      const jobs = jobsOf(args).slice(0, MAX_JOBS);
      if (jobs.length === 0) return { text: 'There are no jobs.', done: 'Sub-agent', failed: true };
      const model = await options.model();
      const answers = await Promise.allSettled(
        jobs.map(({ job }) => answer(job, model.id, signal)),
      );
      const failed = answers.filter((result) => result.status === 'rejected');
      const text = answers
        .map((result, index) =>
          result.status === 'fulfilled'
            ? `## ${jobs[index]!.title}\n${result.value}`
            : `## ${jobs[index]!.title}\nNot answered: ${errorMessage(result.reason)}`,
        )
        .join('\n\n');
      const done = `${model.name} looked into ${titles(args)}`;
      return failed.length === jobs.length
        ? { text: `${text}\n\nDo it yourself.`, done: `Sub-agent: ${titles(args)}`, failed: true }
        : {
            text,
            done: failed.length > 0 ? `${done} (${plural(failed.length, 'job')} failed)` : done,
          };
    },
  };
}

function jobsOf(args: Record<string, unknown>): { title: string; job: string }[] {
  return (Array.isArray(args.jobs) ? args.jobs : []).flatMap((given: unknown) => {
    const { title, job } = (given ?? {}) as { title?: unknown; job?: unknown };
    return typeof job === 'string' && job.trim()
      ? [{ title: typeof title === 'string' && title.trim() ? title.trim() : 'the paper', job }]
      : [];
  });
}

const titles = (args: Record<string, unknown>) =>
  jobsOf(args)
    .map(({ title }) => title)
    .join('; ');
