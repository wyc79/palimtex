/** The agent's sign-ins as the main process keeps them, with a stand-in for the system's cipher. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { MainCredentials } from '../src/host/agent.js';
import { SecretStore, type Cipher } from '../src/main/secrets.js';
import { MainMethods } from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-secrets-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

let file: string;
let count = 0;
let logged: string[];
beforeEach(() => {
  file = path.join(temp, String(++count), 'agent', 'accounts.json');
  logged = [];
});

/** Turns the text around; `fails` as when the person does not let the app open the Keychain. */
function cipher(options: { available?: boolean; fails?: boolean } = {}): Cipher {
  const turned = (data: Buffer) => Buffer.from(data).reverse();
  return {
    available: () => Promise.resolve(options.available ?? true),
    encrypt: (text) => Promise.resolve(turned(Buffer.from(text))),
    decrypt: (data) =>
      options.fails ? Promise.reject(new Error('denied')) : Promise.resolve(`${turned(data)}`),
  };
}
const store = (options?: Parameters<typeof cipher>[0]) =>
  new SecretStore(file, cipher(options), (line) => logged.push(line));

async function set(secrets: SecretStore, id: string, key: string): Promise<void> {
  const owner = {};
  await secrets.begin(owner, id);
  await secrets.end(owner, id, { type: 'api_key', key });
}

describe('the sign-ins kept for the agent', () => {
  it('are kept encrypted, for this person only, and read again after a restart', async () => {
    await set(store(), 'anthropic', 'sk-invented');
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain('sk-invented');
    expect(fs.statSync(file).mode & 0o077).toBe(0);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['accounts.json']);
    const again = store();
    expect(again.list()).toEqual([{ id: 'anthropic', type: 'api_key' }]);
    expect(await again.read('anthropic')).toEqual({ type: 'api_key', key: 'sk-invented' });
  });

  it('are forgotten when the person signs out, also on disk', async () => {
    const secrets = store();
    await set(secrets, 'openai', 'one');
    await set(secrets, 'mistral', 'two');
    const owner = {};
    await secrets.begin(owner, 'openai');
    await secrets.end(owner, 'openai', null);
    expect(secrets.list().map(({ id }) => id)).toEqual(['mistral']);
    expect(
      store()
        .list()
        .map(({ id }) => id),
    ).toEqual(['mistral']);
    expect(await store().read('openai')).toBeUndefined();
  });

  it('are never written where the system cannot encrypt: they last until the app quits', async () => {
    const secrets = store({ available: false });
    await set(secrets, 'openai', 'sk-invented');
    expect(await secrets.read('openai')).toMatchObject({ key: 'sk-invented' });
    expect(secrets.list()).toHaveLength(1);
    expect(fs.existsSync(file)).toBe(false);
    expect(logged.join()).not.toContain('sk-invented');
  });

  it('that the system will not open count as none, so the person signs in again', async () => {
    await set(store(), 'openai', 'sk-invented');
    expect(await store({ fails: true }).read('openai')).toBeUndefined();
    expect(logged.at(-1)).toContain('openai could not be opened');
  });

  it('are changed by one window at a time, each seeing what the other left', async () => {
    const secrets = store();
    const [first, second] = [{}, {}];
    await secrets.begin(first, 'openai');
    let turn = false;
    const waiting = secrets.begin(second, 'openai').then((current) => {
      turn = true;
      return current;
    });
    await set(secrets, 'mistral', 'other accounts do not wait');
    expect(turn).toBe(false);
    await expect(secrets.end(second, 'openai')).rejects.toThrow('not being changed');
    await secrets.end(first, 'openai', { type: 'oauth', refresh: 'new' });
    expect(await waiting).toEqual({ type: 'oauth', refresh: 'new' });
  });

  it('are free again when the window changing them, or waiting to, is closed', async () => {
    const secrets = store();
    const [first, second, third] = [{}, {}, {}];
    await secrets.begin(first, 'openai');
    const closed = secrets.begin(second, 'openai');
    secrets.release(second);
    const last = secrets.begin(third, 'openai');
    secrets.release(first);
    expect(await closed).toBeUndefined();
    await last;
    await secrets.end(third, 'openai', { type: 'api_key', key: 'third' });
    expect(await secrets.read('openai')).toMatchObject({ key: 'third' });
  });

  it('reach Pi through the window’s host', async () => {
    const secrets = store();
    const [hostSide, mainSide] = memoryTransportPair();
    const main = new RpcEndpoint(mainSide);
    main.handle(MainMethods.secretList, () => secrets.list());
    main.handle(MainMethods.secretRead, (p: { id: string }) => secrets.read(p.id));
    main.handle(MainMethods.secretBegin, (p: { id: string }) => secrets.begin(main, p.id));
    main.handle(MainMethods.secretEnd, (p: { id: string; next?: never }) =>
      secrets.end(main, p.id, p.next),
    );
    const credentials = new MainCredentials(new RpcEndpoint(hostSide));
    const key = { type: 'api_key', key: 'sk-invented' } as const;
    expect(await credentials.modify('openai', () => Promise.resolve(key))).toEqual(key);
    expect(await credentials.list()).toEqual([{ providerId: 'openai', type: 'api_key' }]);
    // Unchanged, and a change that fails, both leave it as it was and free.
    expect(await credentials.modify('openai', () => Promise.resolve(undefined))).toEqual(key);
    const failing = credentials.modify('openai', () => Promise.reject(new Error('offline')));
    await expect(failing).rejects.toThrow('offline');
    expect(await credentials.read('openai')).toEqual(key);
    await credentials.delete('openai');
    expect(await credentials.list()).toEqual([]);
  });
});
