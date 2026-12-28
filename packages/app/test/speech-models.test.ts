/**
 * Speech models on this computer (0.2): downloaded only when asked, whole or not at all, gone on
 * with, deleted without a trace, from a server of the test's own; and the recordings they are
 * given. No model is downloaded and no sound recorded here.
 */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  SPEECH_MODELS,
  dictationChoice,
  type SpeechModel,
  type SpeechModelId,
} from '../src/shared/dictation.js';
import { memoryTransportPair, RpcEndpoint } from '../src/shared/rpc.js';
import { ModelStore } from '../src/speech/models.js';
import { SOUND_RATE, speechParts } from '../src/speech/pauses.js';
import {
  RecogniserProcess,
  RecogniserStopped,
  WorkerMethods,
  type SpeechToWrite,
} from '../src/speech/recogniser.js';

const CONTENT = Buffer.from(Array.from({ length: 300_000 }, (_, i) => (i * 7) % 251));
const ID: SpeechModelId = 'sensevoice-small';

let folder: string;
let server: http.Server;
let model: SpeechModel;
/** What the server was asked for, and how it answers. */
let asked: (string | undefined)[];
let answer: { content: Buffer; stopAt?: number; status?: number; ranges: boolean };
/** Breaks the connection of an answer that stopped (`stopAt`), which waits until then. */
let hangUp: () => void;
let changes: number;

beforeEach(async () => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-speech-'));
  asked = [];
  changes = 0;
  answer = { content: CONTENT, ranges: true };
  server = http.createServer((request, response) => {
    const { range } = request.headers;
    asked.push(range);
    const { content, stopAt, status, ranges } = answer;
    if (status) {
      response.writeHead(status).end();
      return;
    }
    const from = ranges && range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    const headers = { 'content-length': content.length - from };
    if (from > 0)
      response.writeHead(206, {
        ...headers,
        'content-range': `bytes ${from}-${content.length - 1}/${content.length}`,
      });
    else response.writeHead(200, headers);
    if (stopAt === undefined) {
      response.end(content.subarray(from));
      return;
    }
    hangUp = () => response.destroy();
    response.write(content.subarray(from, stopAt));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  model = {
    ...SPEECH_MODELS[0]!,
    file: 'model.gguf',
    url: `http://127.0.0.1:${port}/model.gguf`,
    bytes: CONTENT.length,
    sha256: createHash('sha256').update(CONTENT).digest('hex'),
  };
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(folder, { recursive: true, force: true });
});

const storeOf = (freeSpace = 1e12) =>
  new ModelStore({
    folder,
    fetch,
    changed: () => (changes += 1),
    log: () => undefined,
    models: [model],
    freeSpace: () => Promise.resolve(freeSpace),
  });
const stateOf = async (store: ModelStore) => (await store.state()).models[0]!;
/** Download until the connection breaks after `answer.stopAt` bytes, all of them written. */
async function brokenOff(store: ModelStore): Promise<void> {
  const download = store.download(ID);
  while ((await stateOf(store)).onDisk < answer.stopAt!) await new Promise((r) => setTimeout(r, 5));
  hangUp();
  await download;
}
const everything = () => fs.readdirSync(folder, { recursive: true });

describe('a speech model on this computer', () => {
  it('is not there until it is asked for, then whole, checked, and deleted without a trace', async () => {
    const store = storeOf();
    expect(await stateOf(store)).toEqual({ id: ID, state: 'none', onDisk: 0 });
    expect(await store.fileOf(ID)).toBeUndefined();
    expect(asked).toEqual([]);

    await store.download(ID);
    expect(await stateOf(store)).toEqual({ id: ID, state: 'here', onDisk: CONTENT.length });
    expect(fs.readFileSync((await store.fileOf(ID))!)).toEqual(CONTENT);
    expect(everything().filter((file) => String(file).endsWith('.part'))).toEqual([]);
    expect(changes).toBeGreaterThan(1);

    // Asked again, it is here already.
    await store.download(ID);
    expect(asked).toHaveLength(1);

    await store.delete(ID);
    expect(everything()).toEqual([]);
    expect(await stateOf(store)).toEqual({ id: ID, state: 'none', onDisk: 0 });
  });

  it('goes on where a broken download stopped, also after the app was closed', async () => {
    answer.stopAt = 120_000;
    const store = storeOf();
    await brokenOff(store);
    const broken = await stateOf(store);
    expect(broken).toMatchObject({ state: 'part', onDisk: 120_000 });
    expect(broken.problem).toMatch(/Press Download to go on/);
    expect(broken.problem).not.toMatch(/Error|ECONN|terminated/);
    expect(await store.fileOf(ID)).toBeUndefined();

    answer.stopAt = undefined;
    const later = storeOf();
    expect((await stateOf(later)).onDisk).toBe(broken.onDisk);
    await later.download(ID);
    expect(asked.at(-1)).toBe(`bytes=${broken.onDisk}-`);
    expect(fs.readFileSync((await later.fileOf(ID))!)).toEqual(CONTENT);
    expect((await stateOf(later)).problem).toBeUndefined();
  });

  it('begins again where the source cannot go on from the middle', async () => {
    answer.stopAt = 120_000;
    const store = storeOf();
    await brokenOff(store);
    answer = { content: CONTENT, ranges: false };
    await store.download(ID);
    expect(fs.readFileSync((await store.fileOf(ID))!)).toEqual(CONTENT);
  });

  it('is never used when it is not the one the app knows', async () => {
    const other = Buffer.from(CONTENT);
    other[1000] ^= 1;
    for (const content of [other, Buffer.concat([CONTENT, CONTENT])]) {
      answer = { content, ranges: true };
      const store = storeOf();
      await store.download(ID);
      expect(await store.fileOf(ID)).toBeUndefined();
      const state = await stateOf(store);
      expect(state).toMatchObject({ state: 'none', onDisk: 0 });
      expect(state.problem).toMatch(/not the model as it should be/);
    }
  });

  it('can be cancelled, gone on with and deleted half-finished', async () => {
    answer.stopAt = 100_000;
    const store = storeOf();
    const download = store.download(ID);
    while ((await stateOf(store)).onDisk === 0) await new Promise((r) => setTimeout(r, 5));
    expect((await stateOf(store)).state).toBe('downloading');
    expect(store.download(ID)).toBe(download);
    await store.cancel(ID);
    await download;
    const stopped = await stateOf(store);
    expect(stopped.state).toBe('part');
    expect(stopped.problem).toBeUndefined();

    // Deleted while it downloads: nothing is left, nor comes after.
    const again = store.download(ID);
    while ((await stateOf(store)).state !== 'downloading')
      await new Promise((r) => setTimeout(r, 5));
    await store.delete(ID);
    await again;
    expect(everything()).toEqual([]);
  });

  it('says in words why not: no room, not found, no connection', async () => {
    const full = storeOf(1000);
    await full.download(ID);
    expect((await stateOf(full)).problem).toMatch(/not enough room on the disk/);
    expect(asked).toEqual([]);

    answer.status = 404;
    const gone = storeOf();
    await gone.download(ID);
    expect((await stateOf(gone)).problem).toMatch(/did not give the model.*404/);

    model = { ...model, url: 'http://127.0.0.1:1/model.gguf' };
    const offline = storeOf();
    await offline.download(ID);
    expect((await stateOf(offline)).problem).toMatch(/no connection to the internet/);
  });

  it('is named with a fixed revision, a size and a hash', () => {
    for (const { url, sha256, bytes, goodFor, licence } of SPEECH_MODELS) {
      expect(url).toMatch(/^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/resolve\/[0-9a-f]{40}\//);
      expect(sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(bytes).toBeGreaterThan(1e8);
      expect(goodFor && licence).toBeTruthy();
    }
  });
});

describe('the person’s choice', () => {
  it('is the system’s dictation until they choose, whatever was saved', () => {
    for (const saved of [undefined, null, 'own', { use: 'other', model: 'whisper', words: 'x' }])
      expect(dictationChoice(saved)).toEqual({
        use: 'system',
        model: 'sensevoice-small',
        language: 'auto',
        putsRight: true,
        words: [],
      });
    expect(
      dictationChoice({
        use: 'own',
        language: 'zh',
        putsRight: false,
        words: [' Varga ', '', 3, 'Varga'],
      }),
    ).toMatchObject({ use: 'own', language: 'zh', putsRight: false, words: ['Varga'] });
    expect(dictationChoice({ language: 'toString' }).language).toBe('auto');
  });
});

/** Speech as a model hears it: loud and less loud, `seconds` long. */
const speech = (seconds: number, level = 0.2) =>
  Float32Array.from(
    { length: seconds * SOUND_RATE },
    (_, i) => Math.sin(i / 9) * level * (0.55 + 0.45 * Math.sin(i / 1600)),
  );
const quiet = (seconds: number, level = 0.0005) =>
  Float32Array.from({ length: seconds * SOUND_RATE }, (_, i) => Math.sin(i * 1.7) * level);
const joined = (...parts: Float32Array[]) => Float32Array.from(parts.flatMap((part) => [...part]));
const seconds = (part: Float32Array) => part.length / SOUND_RATE;

describe('a recording taken apart at its pauses', () => {
  it('has nothing in it when nobody spoke', () => {
    expect(speechParts(new Float32Array(0))).toEqual([]);
    expect(speechParts(new Float32Array(5 * SOUND_RATE))).toEqual([]);
    expect(speechParts(quiet(5))).toEqual([]);
    // A fan.
    expect(speechParts(quiet(5, 0.02))).toEqual([]);
  });

  it('keeps all that was said, and little of the silence', () => {
    const [part, ...more] = speechParts(joined(quiet(3), speech(2), quiet(6), speech(1), quiet(4)));
    expect(more).toEqual([]);
    expect(seconds(part!)).toBeGreaterThan(3);
    expect(seconds(part!)).toBeLessThan(4.5);
    // Without a pause at all, and in a room that is not quiet.
    expect(seconds(speechParts(speech(4))[0]!)).toBeCloseTo(4, 0);
    const room = joined(quiet(1, 0.01), speech(2), quiet(1, 0.01));
    expect(seconds(speechParts(room)[0]!)).toBeGreaterThan(1.9);
  });

  it('is in parts of half a minute at most, cut at a pause', () => {
    const parts = speechParts(joined(speech(20), quiet(2), speech(20), quiet(2), speech(5)));
    expect(parts.map((part) => Math.round(seconds(part)))).toEqual([20, 26]);
    const long = speechParts(speech(70));
    expect(long.length).toBe(3);
    expect(long.reduce((sum, part) => sum + seconds(part), 0)).toBeCloseTo(70, 0);
    for (const part of long) expect(seconds(part)).toBeLessThanOrEqual(28);
  });
});

describe('the process a model runs in', () => {
  const hello: SpeechToWrite = {
    file: '/models/a.gguf',
    sound: speech(1),
    language: 'auto',
    words: [],
    takesWords: false,
  };
  /** A process of the test's own: what it was told, and how it ends. */
  function stand() {
    const started: { exit(code: number): void; killed: boolean; stuck: boolean }[] = [];
    const isStuck = { next: false };
    const process = new RecogniserProcess(
      () => {
        const [here, there] = memoryTransportPair();
        const listeners: ((code: number) => void)[] = [];
        const one = {
          exit: (code: number) => listeners.forEach((listener) => listener(code)),
          killed: false,
          stuck: isStuck.next,
        };
        started.push(one);
        const worker = new RpcEndpoint(there);
        worker.handle(WorkerMethods.prepare, () => undefined);
        worker.handle(WorkerMethods.write, ({ sound }: SpeechToWrite) =>
          one.stuck ? new Promise(() => undefined) : `said for ${seconds(sound)} s`,
        );
        return {
          transport: here,
          onExit: (listener) => listeners.push(listener),
          kill: () => {
            one.killed = true;
            one.exit(0);
            return Promise.resolve();
          },
        };
      },
      () => undefined,
      20,
    );
    return { process, started, isStuck };
  }

  it('is started when needed, kept between recordings and ended when nobody speaks', async () => {
    const { process, started } = stand();
    expect(started).toHaveLength(0);
    await process.prepare(hello);
    expect(await process.write(hello)).toBe('said for 1 s');
    expect(started).toHaveLength(1);
    while (!started[0]!.killed) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await process.write(hello)).toBe('said for 1 s');
    expect(started).toHaveLength(2);
    await process.release();
    expect(started[1]!.killed).toBe(true);
  });

  it('can crash: the recording fails, and the next one is written by a new process', async () => {
    const { process, started, isStuck } = stand();
    isStuck.next = true;
    const written = process.write(hello);
    const failed = expect(written).rejects.toBeInstanceOf(RecogniserStopped);
    started[0]!.exit(11);
    await failed;
    isStuck.next = false;
    expect(await process.write(hello)).toBe('said for 1 s');
    await process.release();
  });
});
