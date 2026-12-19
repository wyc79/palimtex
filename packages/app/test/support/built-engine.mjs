/**
 * The built-in agent's engine as the app ships it: bundled into the folder given, loaded from
 * there, and taken through every way of signing in to a first question to that provider. The
 * network is a stand-in that says no to each question, so nothing leaves this computer. Prints
 * what happened to each way, as JSON. Run by agent-bundle.test.ts in a process of its own.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import process from 'node:process';
import { URL, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import * as esbuild from 'esbuild';
import { agentBundle } from '../../scripts/agent-bundle.mjs';

const { AbortController, Response } = globalThis;
const folder = process.argv[2];
// The app's own Node has zstd; an older one running the tests may not (see scripted-pi.ts).
zlib.createZstdDecompress ??= () => {
  throw new Error('This Node has no zstd.');
};
// ChatGPT's sign-in listens on a fixed port: not on the address a person's own sign-in uses.
process.env.PI_OAUTH_CALLBACK_HOST = '::1';

/** The provider each question went to. */
let asked = [];
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' ? input : (input.url ?? input.href));
  const json = (status, body) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  if (url.href === 'https://auth.openai.com/api/accounts/oauth/token') {
    return json(200, {
      access_token: 'invented-access',
      refresh_token: 'invented-refresh',
      id_token: 'invented-id',
      scope: 'openid chatgpt.tokens.use.direct',
      expires_in: 3600,
    });
  }
  if (url.href === 'https://openrouter.ai/api/v1/auth/keys') return json(200, { key: 'invented' });
  asked.push(`${init?.method ?? input.method ?? 'GET'} ${url.host}`);
  return json(401, { error: { message: 'Invented refusal' } });
};

/** Accounts and keys, kept for this run. */
function memoryCredentials() {
  const kept = new Map();
  return {
    read: async (id) => kept.get(id),
    list: async () => [...kept].map(([providerId, { type }]) => ({ providerId, type })),
    async modify(id, change) {
      const next = await change(kept.get(id));
      if (next) kept.set(id, next);
      return next ?? kept.get(id);
    },
    delete: async (id) => void kept.delete(id),
  };
}

/** The browser's part: agree, and end on the address the page was asked to return to. */
function browser() {
  let page;
  const opened = new Promise((resolve) => (page = resolve));
  return {
    signal: new AbortController().signal,
    openPage: (url) => page(new URL(url)),
    async askAddress() {
      const { searchParams } = await opened;
      const back = new URL(searchParams.get('redirect_uri') ?? searchParams.get('callback_url'));
      back.searchParams.set('code', 'invented-code');
      back.searchParams.set('client_id', 'invented-client');
      if (searchParams.get('state')) back.searchParams.set('state', searchParams.get('state'));
      return back.href;
    },
  };
}

const bundle = path.join(folder, 'agent');
await esbuild.build(agentBundle(bundle));
const { createPiEngine } = await import(pathToFileURL(path.join(bundle, 'pi-engine.mjs')).href);

const results = {};
const ways = (await newEngine('ways')).signInWays;
for (const way of ways) {
  asked = [];
  try {
    const engine = await newEngine(way.id);
    if (way.method === 'key') await engine.signInWithKey(way, 'sk-invented');
    else await engine.signIn(way, browser());
    const session = await engine.open({
      model: engine.defaultModel(await engine.models()),
      tools: [],
      instructions: () => ({ base: 'You help with a paper.', added: '' }),
      keep: false,
    });
    const { outcome, problem } = await session.run('Hello', () => undefined);
    session.close();
    results[way.id] = { asked: [...new Set(asked)], outcome, problem };
  } catch (error) {
    results[way.id] = { failed: String(error).split('\n')[0] };
  }
}
fs.writeSync(1, JSON.stringify(results));
process.exit(0);

function newEngine(name) {
  return createPiEngine({
    dataDir: path.join(folder, name),
    modelsFile: path.join(folder, name, 'models.json'),
    credentials: memoryCredentials(),
    deviceId: () => '00000000-0000-4000-8000-000000000000',
  });
}
