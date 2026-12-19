/**
 * KF-D62: "Cannot find module '…/app.asar/dist/agent/openai-chatgpt.ts'" on Sign in with ChatGPT.
 * The other tests run Pi from its own folder, where every file is; the app ships it bundled.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-agent-bundle-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

describe('KF-D62 the built-in agent as the app ships it', () => {
  let ways: Record<string, unknown>;
  beforeAll(async () => {
    const script = fileURLToPath(new URL('support/built-engine.mjs', import.meta.url));
    const { stdout } = await promisify(execFile)(process.execPath, [script, temp]);
    ways = JSON.parse(stdout) as Record<string, unknown>;
  }, 60_000);

  const reached = (host: string) => ({
    asked: [`POST ${host}`],
    outcome: 'failed',
    problem: 'Invented refusal',
  });

  it('original: signs in with ChatGPT, then asks OpenAI', () => {
    expect(ways.chatgpt).toEqual(reached('api.openai.com'));
  });

  it('v1: signs in with OpenRouter (broken the same way), then asks it', () => {
    expect(ways.openrouter).toEqual(reached('openrouter.ai'));
  });

  it('v2: every key offered gets to its provider', () => {
    expect(Object.keys(ways)).toHaveLength(7);
    expect(ways).toMatchObject({
      'anthropic-key': reached('api.anthropic.com'),
      'openai-key': reached('api.openai.com'),
      'google-key': reached('generativelanguage.googleapis.com'),
      'deepseek-key': reached('api.deepseek.com'),
      'mistral-key': reached('api.mistral.ai'),
    });
  });
});
