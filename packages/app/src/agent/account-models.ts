/**
 * Which of a provider's models an account can use (KF-D64). Pi knows everything OpenAI and
 * OpenCode sell; a plan or a key has less, and choosing any other model ends in a refusal. So
 * the provider is asked with the account's own key, once per start and after each sign-in, and
 * its last answer is kept for a start without a network.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Api, Model } from '@earendil-works/pi-ai';
import { OPENAI_CODEX_MODELS } from '@earendil-works/pi-ai/providers/openai-codex.models';

/** Where a provider says what the key it is asked with can use. */
const LISTS: Record<string, string> = {
  openai: 'https://api.openai.com/v1/models',
  'opencode-go': 'https://opencode.ai/inference/go/v1/models',
  opencode: 'https://opencode.ai/inference/v1/models',
};
/** After no answer, how long until it is asked again. */
const ASK_AGAIN_MS = 60_000;

type Method = 'account' | 'key';
interface Listed {
  method: Method;
  ids: string[];
}

export interface AccountModelsOptions {
  /** Where the last answers are kept. */
  file: string;
  userAgent: string;
  /** The account's key or token, renewed if it ran out. */
  key(provider: string): Promise<string | undefined>;
}

export class AccountModels {
  private readonly asked = new Map<
    string,
    { method: Method; at: number; answered: boolean; ids: Promise<string[] | undefined> }
  >();

  constructor(private readonly options: AccountModelsOptions) {}

  /** Of a provider's models, those the account signed in this way can use. */
  async usable<T extends Model<Api>>(
    provider: string,
    method: Method,
    models: readonly T[],
  ): Promise<readonly T[]> {
    // OpenCode answers its free models only to its own app, though it lists them for every key.
    const sold =
      provider === 'opencode' ? models.filter(({ cost }) => cost.input || cost.output) : models;
    if (!LISTS[provider]) return sold;
    const ids = await this.ids(provider, method);
    if (ids && method === 'account') {
      // A plan's list starts with what its provider recommends.
      return ids.flatMap((id) => sold.find((model) => model.id === id) ?? []);
    }
    if (ids) return sold.filter((model) => ids.includes(model.id));
    if (method === 'key') return sold;
    const inPlans = new Set<string>(Object.values(OPENAI_CODEX_MODELS).map(({ id }) => id));
    return sold.filter((model) => inPlans.has(model.id));
  }

  /** Somebody else may be signed in now. */
  forget(provider: string): void {
    this.asked.delete(provider);
    this.keep(provider, undefined);
  }

  private ids(provider: string, method: Method): Promise<string[] | undefined> {
    const before = this.asked.get(provider);
    if (before?.method === method && (before.answered || Date.now() - before.at < ASK_AGAIN_MS))
      return before.ids;
    const asking = {
      method,
      at: Date.now(),
      answered: true,
      ids: this.ask(provider, method).then(
        (ids) => {
          if (this.asked.get(provider) === asking) this.keep(provider, { method, ids });
          return ids;
        },
        () => {
          asking.answered = false;
          asking.at = Date.now();
          const kept = this.kept()[provider];
          return kept?.method === method ? kept.ids : undefined;
        },
      ),
    };
    this.asked.set(provider, asking);
    return asking.ids;
  }

  private async ask(provider: string, method: Method): Promise<string[]> {
    const key = await this.options.key(provider);
    const response = await fetch(LISTS[provider]!, {
      headers: { authorization: `Bearer ${key}`, 'user-agent': this.options.userAgent },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error(`${provider} answered ${response.status}`);
    const list: unknown = await response.json();
    // OpenAI answers a ChatGPT sign-in in a form of its own, with models it says not to show.
    return method === 'account'
      ? (list as { models: { slug: string; visibility: string }[] }).models
          .filter(({ visibility }) => visibility === 'list')
          .map(({ slug }) => slug)
      : (list as { data: { id: string }[] }).data.map(({ id }) => id);
  }

  private kept(): Record<string, Listed | undefined> {
    try {
      return JSON.parse(fs.readFileSync(this.options.file, 'utf8')) as Record<string, Listed>;
    } catch {
      return {}; // nothing kept yet
    }
  }

  private keep(provider: string, listed: Listed | undefined): void {
    fs.mkdirSync(path.dirname(this.options.file), { recursive: true });
    fs.writeFileSync(this.options.file, JSON.stringify({ ...this.kept(), [provider]: listed }));
  }
}
