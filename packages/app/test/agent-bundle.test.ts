/**
 * KF-D62: "Cannot find module '…/app.asar/dist/agent/openai-chatgpt.ts'" on Sign in with ChatGPT.
 * The other tests run Pi from its own folder, where every file is; the app ships it bundled.
 * KF-D63: "also add opencode go and command code goat apis etc".
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentSignInWay } from '../src/shared/agent.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-agent-bundle-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

interface Reached {
  asked: string[];
  outcome: string;
  problem: string;
  /** The model asked when none was chosen. */
  model: string;
  sent: { path: string; agent: string; session: string[] };
}
let offered: AgentSignInWay[];
let ways: Record<string, Reached>;
beforeAll(async () => {
  const script = fileURLToPath(new URL('support/built-engine.mjs', import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [script, temp]);
  ({ offered, ways } = JSON.parse(stdout) as {
    offered: AgentSignInWay[];
    ways: Record<string, Reached>;
  });
}, 60_000);

const reached = (host: string) => ({
  asked: [`POST ${host}`],
  outcome: 'failed',
  problem: 'Invented refusal',
});

describe('KF-D62 the built-in agent as the app ships it', () => {
  it('original: signs in with ChatGPT, then asks OpenAI', () => {
    expect(ways.chatgpt).toMatchObject(reached('api.openai.com'));
  });

  it('v1: signs in with OpenRouter (broken the same way), then asks it', () => {
    expect(ways.openrouter).toMatchObject(reached('openrouter.ai'));
  });

  it('v2: every key offered gets to its provider', () => {
    expect(ways).toMatchObject({
      'anthropic-key': reached('api.anthropic.com'),
      'openai-key': reached('api.openai.com'),
      'google-key': reached('generativelanguage.googleapis.com'),
      'deepseek-key': reached('api.deepseek.com'),
      'mistral-key': reached('api.mistral.ai'),
      'opencode-go': reached('opencode.ai'),
      'command-code': reached('api.commandcode.ai'),
      'opencode-zen': reached('opencode.ai'),
      'xai-key': reached('api.x.ai'),
      'moonshotai-key': reached('api.moonshot.ai'),
      'minimax-key': reached('api.minimax.io'),
      'groq-key': reached('api.groq.com'),
      'together-key': reached('api.together.ai'),
      'fireworks-key': reached('api.fireworks.ai'),
      'huggingface-key': reached('router.huggingface.co'),
    });
    expect(Object.keys(ways)).toHaveLength(17);
  });
});

describe('KF-D64 only the models an account can use, as the app ships it', () => {
  it('v9: just signed in with ChatGPT, it starts on a model of the plan', () => {
    expect(ways.chatgpt!.model).toBe('openai/gpt-6-luna');
    expect(ways['openai-key']!.model).toBe('openai/gpt-6.2-sol');
  });
});

describe('KF-D63 more providers for the built-in agent', () => {
  it('original: an OpenCode Go key is used on the plan, a Command Code key on its API', () => {
    expect(ways['opencode-go']).toMatchObject({
      model: 'opencode-go/kimi-k3.1-pro',
      sent: { path: '/inference/go/openai/v1/chat/completions', session: ['x-opencode-session'] },
    });
    expect(ways['command-code']).toMatchObject({
      model: 'command-code/moonshotai/Kimi-K3.1-Pro',
      sent: { path: '/provider/v1/chat/completions', session: ['commandcode-session-id'] },
    });
  });

  it('v7: an OpenCode Zen key is paid per use, not on the plan', () => {
    expect(ways['opencode-zen']).toMatchObject({
      model: 'opencode/kimi-k3.1-pro',
      sent: { path: '/inference/openai/v1/chat/completions', session: ['x-opencode-session'] },
    });
  });

  it('v8: each starts on a model chosen for it, not the first of its list', () => {
    const model = (id: string) => ways[id]!.model;
    expect(model('xai-key')).toBe('xai/grok-4.7');
    expect(model('moonshotai-key')).toBe('moonshotai/kimi-k2.7-code');
    expect(model('minimax-key')).toBe('minimax/MiniMax-M3');
    expect(model('groq-key')).toBe('groq/openai/gpt-oss-120b');
    expect(model('together-key')).toBe('together/moonshotai/Kimi-K3');
    expect(model('fireworks-key')).toBe('fireworks/accounts/fireworks/models/kimi-k3');
    expect(model('huggingface-key')).toBe('huggingface/moonshotai/Kimi-K2.7-Code');
  });

  it('v9: every provider is told it is PalimTeX asking, not the engine inside it', () => {
    for (const [id, way] of Object.entries(ways)) expect(way.sent.agent, id).toBe('PalimTeX/1.2.3');
  });

  it('v10: plans stand apart from what is paid per use, the less usual ones behind a button', () => {
    const ids = (ways: AgentSignInWay[]) => ways.map((way) => way.id);
    expect(ids(offered.filter((way) => way.plan))).toEqual([
      'chatgpt',
      'opencode-go',
      'command-code',
    ]);
    expect(ids(offered.filter((way) => !way.plan && !way.more))).toEqual([
      'openrouter',
      'anthropic-key',
      'openai-key',
      'google-key',
      'deepseek-key',
      'mistral-key',
    ]);
    for (const way of offered.filter((one) => one.method === 'key'))
      expect(way.keyPage, way.id).toMatch(/^https:\/\//);
  });
});
