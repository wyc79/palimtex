/**
 * Command Code (commandcode.ai) as a provider for Pi, which does not have it: the Provider API
 * any agent may use with a key on a GOAT plan and up. The models it has change from week to week,
 * so they are its own list, read when the key is added and at each start, and kept for a start
 * without a network. Pi can refresh a list by itself, but its own refresh on registering a
 * provider may start later and drop what was read; here Pi gets the list as it is.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createProvider,
  type Api,
  type Credential,
  type Model,
  type Provider,
  type ProviderStreams,
} from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { ANTHROPIC_MODELS } from '@earendil-works/pi-ai/providers/anthropic.models';

export const COMMAND_CODE = 'command-code';

const ADDRESS = 'https://api.commandcode.ai/provider';
/** The list does not say how long an answer may be; every model it had can write this much. */
const LONGEST_ANSWER = 32_000;

/** The plans whose key may be used outside its own app, each with what the one before has. */
export const PLANS = [
  { id: 'goat', name: 'GOAT' },
  { id: 'pro', name: 'Pro' },
  { id: 'max', name: 'Max' },
] as const;
/** Kept with the key: nothing Command Code answers tells which plan a key is on. */
const PLAN = 'COMMAND_CODE_PLAN';

/**
 * The plan each model needs, from the pages of the plans (commandcode.ai/goat, /pro and /max) on
 * 19 December 2026: the list of models does not say. A model outside the plan is not refused but
 * charged to the person's credits, so a new one of the three dear makers waits for its entry.
 */
const IN_GOAT = new Set([
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'gpt-6-luna',
  'gpt-5.6-sol',
  'gpt-5.6-luna',
  'google/gemini-helium',
  'google/gemini-3.8-flash',
  'google/gemini-3.7-flash',
]);
const FROM_PRO = new Set([
  'claude-sonnet-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5-20251001',
  'gpt-6.2-sol',
  'gpt-6.1-terra',
  'gpt-6-sol',
  'gpt-5.6-terra',
  'gpt-5.5',
  'gpt-5.4',
  'gpt-5.3-codex',
  'gpt-5.4-mini',
  'google/gemini-4-carbon',
  'google/gemini-4-neon',
  'google/gemini-4-argon',
  'google/gemini-3.6-flash',
  'google/gemini-3.5-flash',
  'google/gemini-3.5-flash-lite',
  'google/gemini-3.1-flash-lite',
  'meta/muse-spark-1.1',
]);
/** The rest of the three makers, and these. */
const FROM_MAX = new Set(['sakana/fugu-ultra', 'meta/muse-wonder-1.0']);
const DEAR_MAKERS = /^(claude-|gpt-|google\/)/;

function planOf(credential: Credential | undefined): (typeof PLANS)[number] {
  const id = credential?.type === 'api_key' ? credential.env?.[PLAN] : undefined;
  return PLANS.find((plan) => plan.id === id) ?? PLANS[0];
}

export const planName = (credential: Credential | undefined) => `${planOf(credential).name} plan`;

function includes(plan: (typeof PLANS)[number], id: string): boolean {
  if (plan.id === 'max' || IN_GOAT.has(id)) return true;
  if (FROM_PRO.has(id)) return plan.id === 'pro';
  return !FROM_MAX.has(id) && !DEAR_MAKERS.test(id);
}

/** A model as its list names it. */
export interface ListedModel {
  id: string;
  name?: string;
  context_length?: number;
  supported_endpoints?: string[];
}

/** The models it has now, kept in `file`. */
export async function readModels(file: string, userAgent: string): Promise<ListedModel[]> {
  const response = await fetch(`${ADDRESS}/v1/models`, {
    headers: { 'user-agent': userAgent },
    signal: AbortSignal.timeout(5000),
  });
  if (!response.ok) throw new Error(`it answered ${response.status}`);
  const { data } = (await response.json()) as { data: ListedModel[] };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data));
  return data;
}

/** The models it had when it was last asked. */
export function keptModels(file: string): ListedModel[] {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as ListedModel[];
  } catch {
    return []; // never asked
  }
}

export function commandCodeProvider(models: readonly ListedModel[]): Provider {
  return createProvider({
    id: COMMAND_CODE,
    name: 'Command Code',
    baseUrl: `${ADDRESS}/v1`,
    auth: {
      apiKey: {
        name: 'Command Code API key',
        login: async ({ prompt }) => ({
          type: 'api_key',
          key: await prompt({ type: 'secret', message: 'Command Code API key' }),
          env: {
            [PLAN]: await prompt({
              type: 'select',
              message: 'Your plan',
              options: PLANS.map(({ id, name }) => ({ id, label: name })),
            }),
          },
        }),
        resolve: ({ credential }) =>
          Promise.resolve(credential?.key ? { auth: { apiKey: credential.key } } : undefined),
      },
    },
    models: models.flatMap(asModel),
    filterModels: (all, credential) => {
      const plan = planOf(credential);
      return all.filter((model) => includes(plan, model.id));
    },
    api: {
      'openai-completions': namingTheConversation(openAICompletionsApi()),
      'anthropic-messages': namingTheConversation(anthropicMessagesApi()),
    },
  });
}

/** Claude is only at Messages, the others at Chat Completions; what only judges is at neither. */
function asModel(listed: ListedModel): Model<Api>[] {
  const at = (endpoint: string) => listed.supported_endpoints?.includes(endpoint);
  const model = {
    id: listed.id,
    name: listed.name ?? listed.id,
    provider: COMMAND_CODE,
    reasoning: false, // each thinks as much as it does by itself: their docs name no setting
    input: ['text' as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: listed.context_length ?? 128_000,
    maxTokens: LONGEST_ANSWER,
  };
  if (at('/chat/completions'))
    return [{ ...model, api: 'openai-completions', baseUrl: `${ADDRESS}/v1` }];
  if (!at('/messages')) return [];
  // Messages is Anthropic's own format, so how Claude thinks is asked for as it is there.
  const claude = Object.values(ANTHROPIC_MODELS).find((one) => one.id === listed.id) as
    Model<'anthropic-messages'> | undefined;
  return [
    {
      ...model,
      api: 'anthropic-messages',
      baseUrl: ADDRESS,
      ...(claude && {
        input: claude.input,
        reasoning: claude.reasoning,
        thinkingLevelMap: claude.thinkingLevelMap,
        compat: {
          forceAdaptiveThinking: claude.compat?.forceAdaptiveThinking,
          supportsTemperature: claude.compat?.supportsTemperature,
        },
      }),
    },
  ];
}

/** From 23 December 2026 it refuses a request that does not name its conversation. */
function namingTheConversation(streams: ProviderStreams): ProviderStreams {
  const named = <T extends { sessionId?: string; headers?: object }>(options: T | undefined) =>
    ({
      ...options,
      headers: {
        ...options?.headers,
        'CommandCode-Session-Id': options?.sessionId ?? randomUUID(),
      },
    }) as T;
  return {
    ...streams,
    stream: (model, context, options) => streams.stream(model, context, named(options)),
    streamSimple: (model, context, options) => streams.streamSimple(model, context, named(options)),
  };
}
