/**
 * KF-D64: "The 'gpt-5.6-sol' model is not supported when using Codex with a ChatGPT account. make
 * sure to only show supported ones so less confusion?" The agent offered everything a provider
 * sells; an account has less. A stand-in network with invented lists.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEngine } from '../src/agent/engine.js';
import { scriptedPi, type ScriptedPi } from './support/scripted-pi.js';

const OPENAI = 'https://api.openai.com/v1/models';
const GO = 'https://opencode.ai/inference/go/v1/models';
const ZEN = 'https://opencode.ai/inference/v1/models';

const chatgptList = (...models: [slug: string, visibility?: string][]) => ({
  models: models.map(([slug, visibility = 'list']) => ({ slug, visibility, display_name: slug })),
});
const keyList = (...ids: string[]) => ({ object: 'list', data: ids.map((id) => ({ id })) });

describe('KF-D64 only the models an account can use', () => {
  let temp: string;
  let pi: ScriptedPi;
  /** What each address answers; one that is missing does not answer. */
  let lists: Record<string, unknown>;
  let asked: { url: string; key: string | null; agent: string | null }[];

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-account-models-'));
    pi = scriptedPi({ dataDir: temp, signedIn: false });
    asked = [];
    lists = {
      [OPENAI]: chatgptList(
        ['gpt-reserve', 'hide'],
        ['gpt-6-luna'],
        ['gpt-5.6-terra', 'hide'],
        ['gpt-5.6-luna'],
        ['gpt-not-known-here'],
      ),
    };
    vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) => {
      const request = new Request(input, init);
      asked.push({
        url: request.url,
        key: request.headers.get('authorization'),
        agent: request.headers.get('user-agent'),
      });
      const list = lists[request.url];
      return list ? Promise.resolve(Response.json(list)) : Promise.reject(new TypeError('offline'));
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  /** Signed in with ChatGPT in an earlier start. */
  const withChatGpt = () =>
    pi.credentials.modify('openai', () =>
      Promise.resolve({
        type: 'oauth',
        access: 'invented-access',
        refresh: 'invented-refresh',
        expires: Date.now() + 3_600_000,
        clientId: 'invented-client',
      }),
    );
  const addKey = (engine: AgentEngine, id: string) =>
    engine.signInWithKey(
      engine.signInWays.find((way) => way.id === id)!,
      'invented-key',
    );
  const ids = async (engine: AgentEngine) => (await engine.models()).map((model) => model.id);

  it('original: a ChatGPT plan offers what OpenAI lists for it, its first one to start on', async () => {
    await withChatGpt();
    const engine = await pi.engine();
    expect(await ids(engine)).toEqual(['openai/gpt-6-luna', 'openai/gpt-5.6-luna']);
    expect(engine.defaultModel(await engine.models())).toBe('openai/gpt-6-luna');
    expect(asked).toEqual([
      { url: OPENAI, key: 'Bearer invented-access', agent: 'PalimTeX/0.0.0' },
    ]);
  });

  it('v1: a plan that has the usual model starts on it', async () => {
    lists[OPENAI] = chatgptList(['gpt-6.3-astra'], ['gpt-6.2-sol'], ['gpt-6-luna']);
    await withChatGpt();
    const engine = await pi.engine();
    expect(engine.defaultModel(await engine.models())).toBe('openai/gpt-6.2-sol');
  });

  it('v2: the plan changed: the next start has its new list; without a network, the last one', async () => {
    await withChatGpt();
    await pi.engine();
    lists[OPENAI] = chatgptList(['gpt-6.2-sol']);
    expect(await ids(await pi.engine())).toEqual(['openai/gpt-6.2-sol']);
    lists = {};
    expect(await ids(await pi.engine())).toEqual(['openai/gpt-6.2-sol']);
  });

  it('v3: a list never read: what ChatGPT plans have, not everything OpenAI sells', async () => {
    lists = {};
    await withChatGpt();
    const offered = await ids(await pi.engine());
    expect(offered).toContain('openai/gpt-6-luna');
    for (const id of ['chat-latest', 'gpt-4o', 'o3', 'gpt-6.2-sol-healthcare'])
      expect(offered).not.toContain(`openai/${id}`);
  });

  it('v4: an OpenAI key offers the models it can use; the plan’s list is not taken for its own', async () => {
    await withChatGpt();
    await pi.engine();
    const engine = await pi.engine();
    lists[OPENAI] = keyList('text-embedding-3-small', 'gpt-6.2-sol', 'gpt-5.6-sol');
    await addKey(engine, 'openai-key');
    expect(await ids(engine)).toEqual(['openai/gpt-5.6-sol', 'openai/gpt-6.2-sol']);
    lists = {};
    await addKey(engine, 'openai-key');
    expect(await ids(engine)).toContain('openai/gpt-4o'); // not known: all, as before
  });

  it('v5: OpenCode Go offers what it still has; OpenCode Zen not what only OpenCode may use', async () => {
    const engine = await pi.engine();
    lists[GO] = keyList('kimi-k3.1-pro', 'glm-5.4', 'jev-1.16');
    await addKey(engine, 'opencode-go');
    expect(await ids(engine)).toEqual(['opencode-go/glm-5.4', 'opencode-go/kimi-k3.1-pro']);
    await engine.signOut('opencode-go');
    lists[ZEN] = keyList('kimi-k3.1-pro', 'muse-ember-1.1-free');
    await addKey(engine, 'opencode-zen');
    expect(await ids(engine)).toEqual(['opencode/kimi-k3.1-pro']);
  });

  it('v6: one provider that does not answer leaves the others alone', async () => {
    await withChatGpt();
    const engine = await pi.engine();
    await addKey(engine, 'deepseek-key');
    await addKey(engine, 'opencode-go'); // no answer
    const offered = await ids(engine);
    expect(offered).toContain('openai/gpt-6-luna');
    expect(offered).toContain('deepseek/deepseek-v4-pro');
    expect(offered).toContain('opencode-go/kimi-k3.1-pro');
    expect(offered).not.toContain('openai/gpt-5.6-sol');
  });
});
