/**
 * The speech models on this computer (Node only, tested with a server of the test's own): each in
 * a folder of its own, downloaded when the person says so, checked against the hash the app has
 * for it, and deleted whole. A download that stopped goes on where it was.
 */
import { createHash, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {
  SPEECH_MODELS,
  roomInWords,
  type SpeechModel,
  type SpeechModelId,
  type SpeechModelState,
  type SpeechModelsDto,
} from '../shared/dictation.js';

/** Left free on the disk beside a model. */
const ROOM_TO_SPARE = 500_000_000;
/** How often the page is told how far a download is. */
const TELL_EVERY_MS = 250;

export interface ModelStoreDeps {
  folder: string;
  fetch(
    url: string,
    init: { headers: Record<string, string>; signal: AbortSignal },
  ): Promise<Response>;
  /** Something about a model changed. */
  changed(): void;
  log(line: string): void;
  models?: readonly SpeechModel[];
  freeSpace?(folder: string): Promise<number>;
}

/** Why a download did not work, in words for the person. */
export class DownloadError extends Error {}

const sizeOf = (file: string): Promise<number> =>
  fs.stat(file).then(
    ({ size }) => size,
    () => 0,
  );

const freeOn = async (folder: string): Promise<number> => {
  const { bavail, bsize } = await fs.statfs(folder);
  return bavail * bsize;
};

export class ModelStore {
  private readonly models: readonly SpeechModel[];
  private readonly downloads = new Map<
    SpeechModelId,
    { stop: AbortController; done: Promise<void>; received: number }
  >();
  private readonly problems = new Map<SpeechModelId, string>();
  private toldAt = 0;

  constructor(private readonly deps: ModelStoreDeps) {
    this.models = deps.models ?? SPEECH_MODELS;
  }

  get folder(): string {
    return this.deps.folder;
  }

  private model(id: SpeechModelId): SpeechModel {
    const model = this.models.find((one) => one.id === id);
    if (!model) throw new Error('PalimTeX does not know this speech model.');
    return model;
  }

  private folderOf(id: SpeechModelId): string {
    return path.join(this.deps.folder, this.model(id).id);
  }

  private partOf(id: SpeechModelId): string {
    return path.join(this.folderOf(id), `${this.model(id).file}.part`);
  }

  /** The model's file, once it is here whole. */
  async fileOf(id: SpeechModelId): Promise<string | undefined> {
    const model = this.model(id);
    const file = path.join(this.folderOf(id), model.file);
    // Its hash was compared before it got this name.
    return (await sizeOf(file)) === model.bytes ? file : undefined;
  }

  async state(): Promise<SpeechModelsDto> {
    const models = this.models.map(async ({ id }): Promise<SpeechModelState> => {
      const download = this.downloads.get(id);
      const problem = this.problems.get(id);
      const file = await this.fileOf(id);
      const onDisk =
        download?.received ?? (file ? await sizeOf(file) : await sizeOf(this.partOf(id)));
      const state = file ? 'here' : download ? 'downloading' : onDisk > 0 ? 'part' : 'none';
      return { id, state, onDisk, ...(problem ? { problem } : {}) };
    });
    return { folder: this.deps.folder, models: await Promise.all(models) };
  }

  /** Download a model, or go on with it; over once it is here, stopped or failed. */
  download(id: SpeechModelId): Promise<void> {
    const running = this.downloads.get(id);
    if (running) return running.done;
    this.problems.delete(id);
    const stop = new AbortController();
    const download = { stop, received: 0, done: Promise.resolve() };
    this.downloads.set(id, download);
    download.done = this.fetchModel(id, download, stop.signal)
      .catch((error: unknown) => {
        if (stop.signal.aborted) return;
        this.deps.log(`speech model ${id}: ${String(error)}`);
        this.problems.set(id, inWords(error));
      })
      .finally(() => {
        this.downloads.delete(id);
        this.deps.changed();
      });
    this.deps.changed();
    return download.done;
  }

  /** Stop a download; what came so far stays, to go on from. */
  async cancel(id: SpeechModelId): Promise<void> {
    const download = this.downloads.get(id);
    download?.stop.abort();
    await download?.done;
  }

  /** Take everything of a model off the disk. Who uses it has let go of it before. */
  async delete(id: SpeechModelId): Promise<void> {
    await this.cancel(id);
    this.problems.delete(id);
    await fs.rm(this.folderOf(id), { recursive: true, force: true, maxRetries: 3 });
    this.deps.changed();
  }

  private async fetchModel(
    id: SpeechModelId,
    download: { received: number },
    signal: AbortSignal,
  ): Promise<void> {
    const model = this.model(id);
    if (await this.fileOf(id)) return;
    await fs.mkdir(this.folderOf(id), { recursive: true });
    const part = this.partOf(id);
    let have = await sizeOf(part);
    if (have > model.bytes) {
      await fs.rm(part);
      have = 0;
    }
    const free = await (this.deps.freeSpace ?? freeOn)(this.deps.folder);
    if (free < model.bytes - have + ROOM_TO_SPARE) {
      throw new DownloadError(
        `There is not enough room on the disk: ${model.name} takes ${roomInWords(model.bytes)}, and ${roomInWords(free)} is free.`,
      );
    }
    let hash = createHash('sha256');
    let fits = true;
    if (have > 0) await addTo(hash, part);
    download.received = have;
    this.deps.changed();
    if (have < model.bytes) {
      const response = await this.deps.fetch(model.url, {
        headers: have > 0 ? { Range: `bytes=${have}-` } : {},
        signal,
      });
      const goesOn = response.status === 206 && isFrom(response, have);
      if (!goesOn && response.status !== 200) {
        throw new DownloadError(
          `${model.source} did not give the model (it answered ${response.status}). Try again later.`,
        );
      }
      if (!goesOn) {
        hash = createHash('sha256');
        have = 0;
      }
      fits = await this.write(response, part, { hash, have, model, download, signal });
    }
    if (!fits || hash.digest('hex') !== model.sha256) {
      await fs.rm(part, { force: true });
      throw new DownloadError(
        'What arrived is not the model as it should be, so it was deleted. Try again.',
      );
    }
    signal.throwIfAborted();
    await fs.rename(part, path.join(this.folderOf(id), model.file));
  }

  /** False when more arrives than the model has. */
  private async write(
    response: Response,
    part: string,
    into: {
      hash: Hash;
      have: number;
      model: SpeechModel;
      download: { received: number };
      signal: AbortSignal;
    },
  ): Promise<boolean> {
    const { hash, have, model, download, signal } = into;
    const file = await fs.open(part, have > 0 ? 'a' : 'w');
    try {
      let received = have;
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        signal.throwIfAborted();
        received += chunk.byteLength;
        if (received > model.bytes) return false;
        await file.write(chunk);
        hash.update(chunk);
        download.received = received;
        this.tell();
      }
    } finally {
      await file.close();
    }
    signal.throwIfAborted();
    if (download.received < model.bytes)
      throw new DownloadError(
        'The download stopped before its end. Press Download to go on where it stopped.',
      );
    return true;
  }

  private tell(): void {
    const now = Date.now();
    if (now - this.toldAt < TELL_EVERY_MS) return;
    this.toldAt = now;
    this.deps.changed();
  }
}

const isFrom = (response: Response, start: number): boolean =>
  response.headers.get('content-range')?.startsWith(`bytes ${start}-`) ?? false;

async function addTo(hash: Hash, file: string): Promise<void> {
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
}

function inWords(error: unknown): string {
  if (error instanceof DownloadError) return error.message;
  const { code } = (error ?? {}) as { code?: string };
  if (code === 'ENOSPC') return 'The disk is full. Make room, then press Download to go on.';
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS')
    return 'PalimTeX may not write to the folder the models are kept in.';
  return 'The download stopped: there may be no connection to the internet. Press Download to go on where it stopped.';
}
