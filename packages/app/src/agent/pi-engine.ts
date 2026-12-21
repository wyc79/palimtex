/**
 * The built-in agent's engine: Pi (@earendil-works/pi-coding-agent, MIT) through its SDK. Pi
 * talks to the model's provider, signs in, keeps and shortens the session, and tries again when
 * a provider is busy. It gets none of its own tools (no shell, no file writing), reads no
 * extensions, skills, settings or instruction files, from the paper's folder or the person's own
 * Pi, and never learns where the paper is on this computer.
 *
 * Built on its own (`dist/agent/`) and loaded when the Agent tab is first used.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CredentialStore, Model } from '@earendil-works/pi-ai';
import { registerLazyOAuthFlows } from '@earendil-works/pi-ai/lazy-oauth';
import {
  ModelRuntime,
  SessionManager,
  SettingsManager,
  createAgentSession,
  createExtensionRuntime,
  type AgentSession,
  type AgentSessionEvent,
  type ResourceLoader,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { AgentAccountDto, AgentModelDto, AgentSignInWay } from '../shared/agent.js';
import { AccountModels } from './account-models.js';
import {
  COMMAND_CODE,
  PLANS,
  commandCodeProvider,
  keptModels,
  planName,
  readModels,
} from './command-code.js';
import type {
  AgentEngine,
  AgentTool,
  EngineEvent,
  EngineInstructions,
  EngineOutcome,
  EngineSession,
  SignInDialogue,
  ToolResult,
} from './engine.js';

// Pi finds its sign-ins by file names a bundle does not have, unless they are named to it so.
registerLazyOAuthFlows();

/**
 * The ways offered: accounts whose sign-in any app may use under its own name (ChatGPT registers
 * the app that asks, OpenRouter makes it a key), and keys. Pi also knows sign-ins registered to
 * it or to other apps (Google AI Ultra is approved for Pi only, GitHub Copilot's goes out as VS
 * Code), and keys of coding plans made for the tools they name; those are not PalimTeX's to use.
 */
export const SIGN_IN_WAYS: readonly AgentSignInWay[] = [
  {
    id: 'chatgpt',
    provider: 'openai',
    name: 'ChatGPT',
    hint: 'A Go, Plus, Pro or Business plan',
    method: 'account',
    plan: true,
  },
  {
    id: 'opencode-go',
    provider: 'opencode-go',
    name: 'OpenCode Go',
    hint: 'A Go or Go Plus plan, with its key',
    method: 'key',
    keyPage: 'https://opencode.ai/console',
    plan: true,
  },
  {
    id: 'command-code',
    provider: COMMAND_CODE,
    name: 'Command Code',
    hint: 'A GOAT, Pro or Max plan, with its key',
    method: 'key',
    keyPage: 'https://commandcode.ai/settings/keys',
    plan: true,
    plans: PLANS,
  },
  {
    id: 'openrouter',
    provider: 'openrouter',
    name: 'OpenRouter',
    hint: 'Many models, one balance',
    method: 'account',
  },
  {
    id: 'anthropic-key',
    provider: 'anthropic',
    name: 'Claude API key',
    hint: 'A Claude plan works with Claude Code instead',
    method: 'key',
    keyPage: 'https://console.anthropic.com/settings/keys',
  },
  {
    id: 'openai-key',
    provider: 'openai',
    name: 'OpenAI API key',
    method: 'key',
    keyPage: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'google-key',
    provider: 'google',
    name: 'Gemini API key',
    method: 'key',
    keyPage: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'deepseek-key',
    provider: 'deepseek',
    name: 'DeepSeek API key',
    method: 'key',
    keyPage: 'https://platform.deepseek.com/api_keys',
  },
  {
    id: 'mistral-key',
    provider: 'mistral',
    name: 'Mistral API key',
    method: 'key',
    keyPage: 'https://console.mistral.ai/api-keys',
  },
  {
    id: 'xai-key',
    provider: 'xai',
    name: 'xAI API key',
    hint: 'Grok',
    method: 'key',
    keyPage: 'https://console.x.ai',
    more: true,
  },
  {
    id: 'moonshotai-key',
    provider: 'moonshotai',
    name: 'Moonshot AI API key',
    hint: 'Kimi',
    method: 'key',
    keyPage: 'https://platform.kimi.ai/console/api-keys',
    more: true,
  },
  {
    id: 'minimax-key',
    provider: 'minimax',
    name: 'MiniMax API key',
    method: 'key',
    keyPage: 'https://platform.minimax.io/console/keys',
    more: true,
  },
  {
    id: 'opencode-zen',
    provider: 'opencode',
    name: 'OpenCode Zen',
    hint: 'Many models, one balance',
    method: 'key',
    keyPage: 'https://opencode.ai/console',
    more: true,
  },
  {
    id: 'groq-key',
    provider: 'groq',
    name: 'Groq API key',
    method: 'key',
    keyPage: 'https://console.groq.com/keys',
    more: true,
  },
  {
    id: 'together-key',
    provider: 'together',
    name: 'Together API key',
    method: 'key',
    keyPage: 'https://api.together.ai/settings/api-keys',
    more: true,
  },
  {
    id: 'fireworks-key',
    provider: 'fireworks',
    name: 'Fireworks API key',
    method: 'key',
    keyPage: 'https://app.fireworks.ai/settings/users/api-keys',
    more: true,
  },
  {
    id: 'huggingface-key',
    provider: 'huggingface',
    name: 'Hugging Face token',
    method: 'key',
    keyPage: 'https://huggingface.co/settings/tokens',
    more: true,
  },
];

/**
 * Pi's own choice for each provider offered; Command Code's is the same as OpenCode's. An account
 * without it starts on the first model it has.
 */
const DEFAULT_MODELS: Record<string, string> = {
  openai: 'gpt-6.2-sol',
  anthropic: 'claude-opus-5-5',
  google: 'gemini-4-argon',
  openrouter: 'moonshotai/kimi-k2.7-code',
  deepseek: 'deepseek-v4-pro',
  mistral: 'mistral-medium-latest',
  'opencode-go': 'kimi-k3.1-pro',
  [COMMAND_CODE]: 'moonshotai/Kimi-K3.1-Pro',
  opencode: 'kimi-k3.1-pro',
  xai: 'grok-4.7',
  moonshotai: 'kimi-k2.7-code',
  minimax: 'MiniMax-M3',
  groq: 'openai/gpt-oss-120b',
  together: 'moonshotai/Kimi-K3',
  fireworks: 'accounts/fireworks/models/kimi-k3',
  huggingface: 'moonshotai/Kimi-K2.7-Code',
};

/** What Pi is told its folder is: the real one can hold the person's name or address. */
const WORKING_FOLDER = '/paper';

export interface PiEngineOptions {
  /** The app's data for this paper's agent; sessions are kept in it. */
  dataDir: string;
  /** Models of the person's own (Pi's models.json: Ollama, LM Studio, a university's server). */
  modelsFile: string;
  /** Signed-in accounts and keys, encrypted by the main process. */
  credentials: CredentialStore;
  /** PalimTeX's version: every provider is told who asks. */
  appVersion: string;
  /** This installation, for sign-ins that name it. */
  deviceId(): string;
  /** Tests: give the runtime a scripted model. */
  prepare?(runtime: ModelRuntime): void;
}

export async function createPiEngine(options: PiEngineOptions): Promise<AgentEngine> {
  const runtime = await ModelRuntime.create({
    credentials: options.credentials,
    modelsPath: options.modelsFile,
    modelsStorePath: path.join(options.dataDir, 'models-store.json'),
    // Pi's own list of models, as of its version: nothing is fetched at start.
    allowModelNetwork: false,
  });
  const userAgent = userAgentOf(options);
  // Pi would name itself to the providers, which ask for the app's own name (OpenCode does).
  const ask = runtime.streamSimple.bind(runtime);
  runtime.streamSimple = (model, context, request) =>
    ask(model, context, {
      ...request,
      identity: { userAgent: { custom: userAgent }, attribution: null },
    });
  const list = commandCodeList(options);
  const signedIn = await runtime.listCredentials();
  const models = signedIn.some((credential) => credential.providerId === COMMAND_CODE)
    ? await readModels(list, userAgent).catch(() => keptModels(list))
    : [];
  runtime.registerNativeProvider(commandCodeProvider(models));
  options.prepare?.(runtime);
  return new PiEngine(runtime, options);
}

const userAgentOf = (options: PiEngineOptions) => `PalimTeX/${options.appVersion}`;
const commandCodeList = (options: PiEngineOptions) =>
  path.join(options.dataDir, 'command-code-models.json');

class PiEngine implements AgentEngine {
  readonly signInWays = SIGN_IN_WAYS;
  private readonly accountModels: AccountModels;

  constructor(
    private readonly runtime: ModelRuntime,
    private readonly options: PiEngineOptions,
  ) {
    this.accountModels = new AccountModels({
      file: path.join(options.dataDir, 'account-models.json'),
      userAgent: userAgentOf(options),
      key: async (provider) => (await runtime.getAuth(provider))?.auth.apiKey,
    });
  }

  /**
   * Who is signed in here. Keys in the environment are left alone: an agent the person did not
   * sign in to must not spend on a key meant for something else.
   */
  async accounts(): Promise<AgentAccountDto[]> {
    const stored = await this.runtime.listCredentials();
    const accounts: AgentAccountDto[] = stored.flatMap((credential) => {
      const method = credential.type === 'oauth' ? ('account' as const) : ('key' as const);
      const way = SIGN_IN_WAYS.find(
        (candidate) => candidate.provider === credential.providerId && candidate.method === method,
      );
      return way ? [{ provider: way.provider, name: way.name, method }] : [];
    });
    for (const account of accounts) {
      const credential = await this.options.credentials.read(account.provider);
      if (!credential) account.locked = true;
      else if (account.provider === COMMAND_CODE) account.plan = planName(credential);
    }
    const known = new Set(accounts.map((account) => account.provider));
    for (const provider of this.ownProviders()) {
      if (known.has(provider)) continue;
      accounts.push({ provider, name: this.providerName(provider), method: 'local' });
    }
    return accounts;
  }

  /** Providers the person added in models.json (and the tests' scripted one). */
  private ownProviders(): string[] {
    const own = new Set(this.runtime.getRegisteredProviderIds());
    own.delete(COMMAND_CODE); // registered by us, for whoever adds a key
    try {
      const file = JSON.parse(fs.readFileSync(this.options.modelsFile, 'utf8')) as {
        providers?: Record<string, { models?: unknown }>;
      };
      for (const [id, provider] of Object.entries(file.providers ?? {})) {
        if (Array.isArray(provider?.models)) own.add(id);
      }
    } catch {
      // none added, or not readable: the models offered are the signed-in accounts'
    }
    return [...own].filter((id) => this.runtime.getProvider(id));
  }

  private providerName(provider: string): string {
    return this.runtime.getProvider(provider)?.name ?? provider;
  }

  async models(): Promise<AgentModelDto[]> {
    const ofEach = await Promise.all(
      (await this.accounts()).map(async ({ provider, method, locked }) => {
        if (locked) return [];
        const all = await this.runtime.getAvailable(provider);
        return method === 'local' ? all : this.accountModels.usable(provider, method, all);
      }),
    );
    return ofEach.flat().map((model) => ({
      id: `${model.provider}/${model.id}`,
      name: model.name,
      provider: model.provider,
      providerName: this.providerName(model.provider),
    }));
  }

  defaultModel(models: readonly AgentModelDto[]): string | undefined {
    const provider = models[0]?.provider;
    const preferred = models.find(
      (model) => model.id === `${provider}/${DEFAULT_MODELS[provider!]}`,
    );
    return (preferred ?? models[0])?.id;
  }

  async signInWithKey(way: AgentSignInWay, key: string, plan?: string): Promise<void> {
    if (way.provider === COMMAND_CODE) {
      const models = await readModels(
        commandCodeList(this.options),
        userAgentOf(this.options),
      ).catch((error: unknown) => {
        const why = error instanceof Error ? error.message : String(error);
        throw new Error(`The models of ${way.name} could not be read: ${why}`);
      });
      this.runtime.registerNativeProvider(commandCodeProvider(models));
    }
    await this.runtime.login(way.provider, 'api_key', {
      prompt: ({ type }) => Promise.resolve(type === 'select' ? (plan ?? '') : key.trim()),
      notify: () => undefined,
    });
    this.accountModels.forget(way.provider);
  }

  async signIn(way: AgentSignInWay, dialogue: SignInDialogue): Promise<void> {
    await this.runtime.login(
      way.provider,
      'oauth',
      {
        signal: dialogue.signal,
        prompt: (prompt) =>
          prompt.type === 'manual_code'
            ? dialogue.askAddress(prompt.signal)
            : Promise.reject(new Error(`This sign-in asks for something new: ${prompt.message}`)),
        notify(event) {
          if (event.type === 'auth_url') dialogue.openPage(event.url);
          else if (event.type === 'device_code')
            dialogue.openPage(event.verificationUri, event.userCode);
        },
      },
      { agentName: 'PalimTeX', getDeviceId: this.options.deviceId },
    );
    this.accountModels.forget(way.provider);
  }

  async signOut(provider: string): Promise<void> {
    await this.runtime.logout(provider);
    this.accountModels.forget(provider);
  }

  async open(options: Parameters<AgentEngine['open']>[0]): Promise<EngineSession> {
    const model = this.model(options.model);
    const { sessions } = this;
    const kept = options.ref && path.join(sessions, path.basename(options.ref));
    const sessionManager =
      options.keep === false
        ? SessionManager.inMemory(WORKING_FOLDER)
        : kept && fs.existsSync(kept)
          ? SessionManager.open(kept, sessions, WORKING_FOLDER)
          : SessionManager.create(WORKING_FOLDER, sessions);
    const results: StepResults = new Map();
    const { session } = await createAgentSession({
      cwd: WORKING_FOLDER,
      agentDir: this.options.dataDir,
      modelRuntime: this.runtime,
      model,
      noTools: 'builtin',
      customTools: options.tools.map((tool) => piTool(tool, results)),
      resourceLoader: onlyOurs(options.instructions),
      settingsManager: SettingsManager.inMemory({
        // Pi would otherwise send requests of its own while the person reads, at their cost.
        cacheWarming: 'off',
        enableAnalytics: false,
      }),
      sessionManager,
    });
    return new PiSession(session, results);
  }

  forget(ref: string): void {
    fs.rmSync(path.join(this.sessions, path.basename(ref)), { force: true });
  }

  private get sessions(): string {
    return path.join(this.options.dataDir, 'sessions');
  }

  private model(id: string): Model<string> {
    const slash = id.indexOf('/');
    const model = this.runtime.getModel(id.slice(0, slash), id.slice(slash + 1));
    if (!model) throw new Error(`The model ${id} is not there anymore. Choose another.`);
    return model as Model<string>;
  }
}

/** PalimTeX's instructions and nothing else Pi could find on this computer. */
function onlyOurs(instructions: () => EngineInstructions): ResourceLoader {
  return {
    getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => instructions().base,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [instructions().added].filter(Boolean),
    getAppendSystemPromptSources: () => [],
    extendResources: () => undefined,
    reload: () => Promise.resolve(),
  };
}

/** What each tool call came to; undefined while it runs, and no entry when Pi never ran it. */
type StepResults = Map<string, ToolResult | undefined>;

function piTool(tool: AgentTool, results: StepResults): ToolDefinition {
  return {
    name: tool.name,
    label: tool.name,
    description: tool.description,
    // TypeBox schemas are JSON Schema objects; ours are written as such.
    parameters: tool.parameters as unknown as ToolDefinition['parameters'],
    // One question to the person at a time.
    ...(tool.asks ? { executionMode: 'sequential' as const } : {}),
    async execute(callId, args, signal, _onUpdate, { model }) {
      results.set(callId, undefined);
      let result = await tool.run(
        args as Record<string, unknown>,
        signal ?? new AbortController().signal,
      );
      if (result.picture && model && !model.input.includes('image'))
        result = unseen(tool.doing(args as Record<string, unknown>), model);
      results.set(callId, result);
      // Pi marks a tool that throws as failed, with the message as its answer.
      if (result.failed) throw new Error(result.text);
      return {
        content: [
          { type: 'text', text: result.text },
          ...(result.picture ? [{ type: 'image' as const, ...result.picture }] : []),
        ],
        details: undefined,
      };
    },
  };
}

/** Pi leaves a picture out for a model without eyes; neither it nor the person is to think it looked. */
function unseen(done: string, { name }: Model<string>): ToolResult {
  return {
    text: `You run on ${name}, which takes no pictures, so you were not shown it. Do not guess what it shows. Work from its caption, the text and the script that draws it, and say that you could not look at the picture.`,
    done,
    failed: true,
    shown: `${name} takes no pictures. Choose another model for this.`,
  };
}

class PiSession implements EngineSession {
  private stopping = false;

  constructor(
    private readonly session: AgentSession,
    private readonly results: StepResults,
  ) {}

  get ref(): string {
    return path.basename(this.session.sessionFile ?? '');
  }

  async run(prompt: string, onEvent: (event: EngineEvent) => void): Promise<EngineOutcome> {
    this.stopping = false;
    // The instructions and notes may have changed since the last prompt: Pi builds its prompt
    // again when its tools are set, and sends the model only what is different.
    this.session.setActiveToolsByName(this.session.getActiveToolNames());
    const end: { message?: { stopReason: string; errorMessage?: string } } = {};
    const stopListening = this.session.subscribe((event) => {
      if (event.type === 'message_end' && event.message.role === 'assistant')
        end.message = event.message;
      for (const told of this.translate(event)) onEvent(told);
    });
    try {
      await this.session.prompt(prompt, { expandPromptTemplates: false });
    } catch (error) {
      return failure(error instanceof Error ? error.message : String(error));
    } finally {
      stopListening();
      this.results.clear();
    }
    if (end.message?.stopReason === 'aborted') return { outcome: 'stopped' };
    if (end.message?.stopReason === 'error')
      return failure(end.message.errorMessage ?? 'The model gave no answer.');
    return { outcome: 'done' };
  }

  private *translate(event: AgentSessionEvent): Generator<EngineEvent> {
    switch (event.type) {
      case 'message_update':
        if (event.assistantMessageEvent.type === 'text_delta')
          yield { type: 'text', delta: event.assistantMessageEvent.delta };
        break;
      case 'message_end':
        if (event.message.role === 'assistant') yield { type: 'textEnd' };
        break;
      case 'tool_execution_start':
        yield {
          type: 'stepStart',
          callId: event.toolCallId,
          tool: event.toolName,
          args: (event.args ?? {}) as Record<string, unknown>,
        };
        break;
      case 'tool_execution_end': {
        if (event.isError && !this.stopping && !this.results.has(event.toolCallId)) {
          // Pi refused the call as the model wrote it, and told the model why (KF D111).
          yield {
            type: 'stepEnd',
            callId: event.toolCallId,
            failed: true,
            text: 'The model made a mistake in this step and was asked to do it again.',
            slip: true,
          };
          break;
        }
        const result = this.results.get(event.toolCallId);
        const content = (event.result as { content?: { text?: string }[] } | undefined)?.content;
        yield {
          type: 'stepEnd',
          callId: event.toolCallId,
          failed: event.isError,
          done: result?.done,
          text:
            result?.shown ?? result?.text ?? content?.map((part) => part.text ?? '').join('') ?? '',
          ...(result?.slip ? { slip: true } : {}),
        };
        break;
      }
      case 'compaction_start':
        yield { type: 'status', text: 'Shortening the conversation' };
        break;
      case 'auto_retry_start':
        yield {
          type: 'status',
          text: `The model did not answer; trying again (${event.attempt} of ${event.maxAttempts})`,
        };
        break;
      case 'compaction_end':
      case 'auto_retry_end':
        yield { type: 'status' };
        break;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    await this.session.abort();
  }

  close(): void {
    this.session.dispose();
  }
}

/** A provider's error as a sentence: its own message, without the JSON or code around it. */
export function failure(message: string): EngineOutcome {
  const status = /\b(4\d\d|5\d\d)\b/.exec(message)?.[1];
  let problem = /\b[45]\d\d "(.+)"$/s.exec(message)?.[1] ?? message;
  const json = message.indexOf('{');
  if (json >= 0) {
    try {
      const body = JSON.parse(message.slice(json)) as {
        message?: unknown;
        error?: { message?: unknown } | string;
      };
      const inner =
        typeof body.error === 'object' ? body.error.message : (body.error ?? body.message);
      if (typeof inner === 'string' && inner) problem = inner;
    } catch {
      // not JSON after all
    }
  }
  const notInPlan = /'([^']+)' model is not supported .*ChatGPT account/.exec(message)?.[1];
  if (notInPlan) problem = `Your ChatGPT plan does not include ${notInPlan}. Choose another model.`;
  const signInAgain =
    status === '401' ||
    status === '403' ||
    /no api key|not authenticated|incorrect api key|invalid[ _]?(x-)?api[ _-]?key|invalid_grant|unauthorized/i.test(
      message,
    );
  return { outcome: 'failed', problem: problem.trim(), ...(signInAgain ? { signInAgain } : {}) };
}
