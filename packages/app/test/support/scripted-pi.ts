/**
 * The real Pi engine with a scripted model instead of a provider: no account, key or network.
 * Import this before anything that imports Pi: its HTTP client asks Node for zstd, which the
 * app's own Node has and an older Node running the tests may not.
 */
import zlib from 'node:zlib';
import type { CredentialStore } from '@earendil-works/pi-ai';
import type { AgentEngine } from '../../src/agent/engine.js';

const older = zlib as unknown as { createZstdDecompress?: unknown };
older.createZstdDecompress ??= () => {
  throw new Error('This Node has no zstd.');
};

const { createPiEngine } = await import('../../src/agent/pi-engine.js');
const { InMemoryCredentialStore } = await import('@earendil-works/pi-ai');
const faux = await import('@earendil-works/pi-ai/providers/faux');

export const { fauxAssistantMessage, fauxText, fauxToolCall } = faux;

type Reply = Parameters<ReturnType<typeof faux.fauxProvider>['setResponses']>[0][number];

export interface ScriptedPi {
  /** Who is signed in, kept from one engine to the next. */
  readonly credentials: CredentialStore;
  engine(): Promise<AgentEngine>;
  /** What the model answers next, in order. */
  say(...replies: Reply[]): void;
  /** Everything each request sent the model, as JSON. */
  readonly requests: string[];
  /** The model each request went to. */
  readonly asked: string[];
}

/** The scripted provider's models: the one used when none is chosen, and a cheaper one without eyes. */
export const MAIN_MODEL = 'scripted/main';
export const CHEAP_MODEL = 'scripted/cheap';

/** Everything a scripted answer says, its words and what it calls tools with, through `change`. */
const inWords = <T>(value: T, change: (text: string) => string): T => {
  if (typeof value === 'string') return change(value) as T;
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => inWords(item, change) as unknown) as T;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, inWords(item as unknown, change)]),
  ) as T;
};

/**
 * `signedIn: false` leaves the scripted model out, so only real sign-ins count. `named`: what the
 * script says as the model would, which is told the numbers of what it makes (`REV-001`).
 */
export function scriptedPi(options: {
  dataDir: string;
  signedIn?: boolean;
  named?: (text: string) => string;
}): ScriptedPi {
  const provider = faux.fauxProvider({
    provider: 'scripted',
    tokensPerSecond: 0,
    models: [
      { id: 'main', name: 'Main' },
      { id: 'cheap', name: 'Cheap', input: ['text'] },
    ],
  });
  const credentials = new InMemoryCredentialStore();
  const requests: string[] = [];
  const asked: string[] = [];
  return {
    credentials,
    requests,
    asked,
    engine: () =>
      createPiEngine({
        dataDir: options.dataDir,
        modelsFile: `${options.dataDir}/models.json`,
        credentials,
        appVersion: '0.0.0',
        deviceId: () => '00000000-0000-4000-8000-000000000000',
        prepare(runtime) {
          if (options.signedIn !== false) runtime.registerNativeProvider(provider.provider);
        },
      }),
    say(...replies) {
      provider.appendResponses(
        replies.map((reply): Reply => (context, streamOptions, state, model) => {
          requests.push(JSON.stringify(context));
          asked.push(`${model.provider}/${model.id}`);
          const { named } = options;
          if (typeof reply === 'function') return reply(context, streamOptions, state, model);
          return named ? { ...reply, content: inWords(reply.content, named) } : reply;
        }),
      );
    },
  };
}

/** The tools a request offers the model: those added over its transcript, less those removed. */
export function toolsOffered(request: string): string[] {
  const offered = new Set<string>();
  const { messages } = JSON.parse(request) as {
    messages: { toolsAdded?: { name: string }[]; toolsRemoved?: { name: string }[] }[];
  };
  for (const { toolsAdded = [], toolsRemoved = [] } of messages) {
    for (const { name } of toolsRemoved) offered.delete(name);
    for (const { name } of toolsAdded) offered.add(name);
  }
  return [...offered];
}
