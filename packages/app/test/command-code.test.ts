/**
 * KF-D63: "also add opencode go and command code goat apis etc". Command Code is the one Pi does
 * not know: its list of models, where each is asked, and the conversation's id it insists on.
 * A stand-in network with an invented list; the other providers are in agent-bundle.test.ts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEngine, EngineSession } from '../src/agent/engine.js';
import { scriptedPi } from './support/scripted-pi.js';
import { commandCodeProvider } from '../src/agent/command-code.js';

const LIST = 'https://api.commandcode.ai/provider/v1/models';
const listed = (id: string, name: string, endpoints: string[]) => ({
  id,
  name,
  object: 'model',
  context_length: 500_000,
  supported_endpoints: endpoints,
});
const MODELS = [
  listed('claude-haiku-5-5', 'Claude Haiku 5.5', ['/messages']),
  listed('invented/one', 'Invented One', ['/chat/completions', '/responses']),
  listed('moonshotai/Kimi-K3.1-Pro', 'Kimi K3.1 Pro', ['/chat/completions']),
  listed('invented/judge', 'Invented Judge', ['/systemone']),
];

interface Asked {
  url: string;
  headers: Headers;
  body: { model?: string };
}

describe('KF-D63 Command Code', () => {
  let temp: string;
  let asked: Asked[];
  let models: typeof MODELS;
  let online: boolean;
  let refusal: { status: number; body: unknown };
  const sessions: EngineSession[] = [];

  beforeEach(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-command-code-'));
    asked = [];
    models = MODELS;
    online = true;
    refusal = { status: 401, body: { error: { message: 'Invented refusal' } } };
    vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (!online) throw new TypeError('fetch failed');
      const request = new Request(input, init);
      if (request.url === LIST) return Response.json({ object: 'list', data: models });
      asked.push({
        url: request.url,
        headers: request.headers,
        body: (await request.json()) as Asked['body'],
      });
      return Response.json(refusal.body, { status: refusal.status });
    });
  });
  afterEach(() => {
    for (const session of sessions.splice(0)) session.close();
    vi.unstubAllGlobals();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  const pi = () => scriptedPi({ dataDir: temp, signedIn: false });
  const addKey = (engine: AgentEngine) => {
    const way = engine.signInWays.find((one) => one.id === 'command-code')!;
    return engine.signInWithKey(way, 'invented-key');
  };
  const open = async (engine: AgentEngine, model: string) => {
    const session = await engine.open({
      model: `command-code/${model}`,
      tools: [],
      instructions: () => ({ base: 'You help with a paper.', added: '' }),
      keep: false,
    });
    sessions.push(session);
    return session;
  };
  const ids = async (engine: AgentEngine) => (await engine.models()).map((model) => model.id);

  it('original: a key brings the models it has now, and a question reaches it', async () => {
    const engine = await pi().engine();
    await addKey(engine);
    expect(await engine.accounts()).toEqual([
      { provider: 'command-code', name: 'Command Code', method: 'key', plan: 'GOAT plan' },
    ]);
    const offered = await engine.models();
    // What only judges and cannot talk is left out.
    expect(offered.map((model) => model.name)).toEqual([
      'Claude Haiku 5.5',
      'Invented One',
      'Kimi K3.1 Pro',
    ]);
    expect(engine.defaultModel(offered)).toBe('command-code/moonshotai/Kimi-K3.1-Pro');

    const session = await open(engine, 'moonshotai/Kimi-K3.1-Pro');
    expect(await session.run('Hello', () => undefined)).toMatchObject({
      outcome: 'failed',
      problem: 'Invented refusal',
    });
    expect(asked[0]!.url).toBe('https://api.commandcode.ai/provider/v1/chat/completions');
    expect(asked[0]!.body.model).toBe('moonshotai/Kimi-K3.1-Pro');
    expect(asked[0]!.headers.get('authorization')).toBe('Bearer invented-key');
    expect(asked[0]!.headers.get('user-agent')).toBe('PalimTeX/0.0.0');
  });

  it('v1: Claude, which it answers for in another place, is asked there', async () => {
    const engine = await pi().engine();
    await addKey(engine);
    await (await open(engine, 'claude-haiku-5-5')).run('Hello', () => undefined);
    expect(asked[0]!.url).toMatch(/^https:\/\/api\.commandcode\.ai\/provider\/v1\/messages(\?|$)/);
    expect(asked[0]!.body.model).toBe('claude-haiku-5-5');
    expect(asked[0]!.headers.get('commandcode-session-id')).toMatch(/^[!-~]{1,256}$/);
  });

  it('KF-D70 v10: Claude is shown pictures; of the others its list does not say', () => {
    const models = commandCodeProvider(MODELS).getModels();
    expect(models.find(({ id }) => id === 'claude-haiku-5-5')!.input).toContain('image');
    expect(models.find(({ id }) => id === 'invented/one')!.input).toEqual(['text']);
  });

  it('v2: every question names its conversation, as it requires from 23 December 2026', async () => {
    const engine = await pi().engine();
    await addKey(engine);
    const first = await open(engine, 'invented/one');
    await first.run('Hello', () => undefined);
    await first.run('Again', () => undefined);
    await (await open(engine, 'invented/one')).run('Hello', () => undefined);
    const named = asked.map((one) => one.headers.get('commandcode-session-id'));
    expect(named).toHaveLength(3);
    expect(named[0]).toMatch(/^[!-~]{1,256}$/);
    expect(named[1]).toBe(named[0]);
    expect(named[2]).not.toBe(named[0]);
  });

  it('v3: new models are there at the next start, and the last list without a network', async () => {
    const app = pi();
    await addKey(await app.engine());
    models = [...MODELS, listed('invented/two', 'Invented Two', ['/chat/completions'])];
    expect(await ids(await app.engine())).toContain('command-code/invented/two');
    online = false;
    expect(await ids(await app.engine())).toContain('command-code/invented/two');
  });

  it('v4: without a network the key is not taken, and says why', async () => {
    const engine = await pi().engine();
    online = false;
    await expect(addKey(engine)).rejects.toThrow(/Command Code.*fetch failed/);
    expect(await engine.accounts()).toEqual([]);
  });

  it('v5: a plan without the API says so in its own words', async () => {
    const engine = await pi().engine();
    await addKey(engine);
    const message = "You're on an invented plan, which works only in Command Code.";
    refusal = { status: 403, body: { error: { message, code: 'upgrade_required' } } };
    const session = await open(engine, 'invented/one');
    expect(await session.run('Hello', () => undefined)).toEqual({
      outcome: 'failed',
      problem: message,
      signInAgain: true,
    });
  });

  describe('KF-D64: only what the plan includes, since the rest is charged to credits', () => {
    const every = [
      listed('claude-haiku-5-5', 'Claude Haiku 5.5', ['/messages']),
      listed('claude-sonnet-5', 'Claude Sonnet 5', ['/messages']),
      listed('claude-opus-5-5', 'Claude Opus 5.5', ['/messages']),
      listed('claude-opus-9', 'Claude Opus 9', ['/messages']),
      listed('meta/muse-wonder-1.0', 'Muse Wonder', ['/chat/completions']),
      listed('moonshotai/Kimi-K3.1-Pro', 'Kimi K3.1 Pro', ['/chat/completions']),
      listed('invented/one', 'Invented One', ['/chat/completions']),
    ];
    const names = async (engine: AgentEngine) => (await engine.models()).map(({ name }) => name);
    const onPlan = (engine: AgentEngine, plan?: string) =>
      engine.signInWithKey(
        engine.signInWays.find((one) => one.id === 'command-code')!,
        'invented-key',
        plan,
      );

    it('v7: GOAT, Pro and Max each offer their own, kept over a restart', async () => {
      models = every;
      const app = pi();
      const goat = ['Claude Haiku 5.5', 'Kimi K3.1 Pro', 'Invented One'];
      await onPlan(await app.engine(), 'goat');
      const again = await app.engine();
      expect(await names(again)).toEqual(goat);
      expect(await again.accounts()).toEqual([
        { provider: 'command-code', name: 'Command Code', method: 'key', plan: 'GOAT plan' },
      ]);
      await onPlan(again, 'pro');
      expect(await names(again)).toEqual(['Claude Haiku 5.5', 'Claude Sonnet 5', ...goat.slice(1)]);
      await onPlan(again, 'max');
      expect(await names(again)).toEqual(every.map(({ name }) => name));
    });

    it('v8: a key added before the plan was asked for counts as GOAT', async () => {
      models = every;
      const app = pi();
      await app.credentials.modify('command-code', () =>
        Promise.resolve({ type: 'api_key', key: 'invented-key' }),
      );
      expect(await names(await app.engine())).not.toContain('Claude Opus 5.5');
    });
  });

  it('v6: nobody signed in to it: it is not asked for anything', async () => {
    const lists = vi.fn(() => Promise.reject(new TypeError('fetch failed')));
    vi.stubGlobal('fetch', lists);
    const engine = await pi().engine();
    expect(await engine.accounts()).toEqual([]);
    expect(await engine.models()).toEqual([]);
    expect(lists).not.toHaveBeenCalled();
  });
});
