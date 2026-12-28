/**
 * What writes down a recording. `Recogniser` is all the app knows of it: a stand-in takes its
 * place in tests, and another one (the system's own, a newer package) can later.
 * `RecogniserProcess` runs a model in a process of its own (./worker.ts), so that a crash there
 * leaves the window as it is, and ends it when nobody has spoken for a while.
 */
import type { DictationChoice } from '../shared/dictation.js';
import { RpcEndpoint, type RpcTransport } from '../shared/rpc.js';

export interface SpeechFile {
  /** The model's file on this computer. */
  file: string;
  takesWords: boolean;
}

export interface SpeechToWrite extends SpeechFile {
  /** One channel at `SOUND_RATE`. */
  sound: Float32Array;
  language: DictationChoice['language'];
  words: readonly string[];
}

export interface Recogniser {
  /** Make a model ready, while the person is still speaking. */
  prepare(model: SpeechFile): Promise<void>;
  /** The words said; '' when nothing was. */
  write(speech: SpeechToWrite): Promise<string>;
  /** Let go of a model's file before it is deleted; without one, of whatever is ready. */
  release(file?: string): Promise<void>;
}

export const WorkerMethods = { prepare: 'speech.prepare', write: 'speech.write' } as const;

export interface WorkerProcess {
  transport: RpcTransport;
  onExit(listener: (code: number) => void): void;
  /** Resolves once the process is gone. */
  kill(): Promise<void>;
}

/** A model stays ready this long after the last recording. */
const IDLE_MS = 5 * 60_000;

/** The process ended in the middle of its work. */
export class RecogniserStopped extends Error {}

export class RecogniserProcess implements Recogniser {
  private running: { process: WorkerProcess; rpc: RpcEndpoint } | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private atWork = 0;
  /** The model it was last asked for. */
  private file: string | undefined;

  constructor(
    private readonly start: () => WorkerProcess,
    private readonly log: (line: string) => void,
    private readonly idleMs = IDLE_MS,
  ) {}

  private endpoint(): RpcEndpoint {
    if (this.running) return this.running.rpc;
    const process = this.start();
    const rpc = new RpcEndpoint(process.transport);
    const running = { process, rpc };
    this.running = running;
    process.onExit((code) => {
      if (this.running !== running) return;
      this.running = undefined;
      if (this.atWork > 0) this.log(`the speech process ended while at work (${code})`);
      rpc.close('The speech process ended');
    });
    return rpc;
  }

  private async ask<T>(method: string, params: SpeechFile): Promise<T> {
    clearTimeout(this.idle);
    this.file = params.file;
    this.atWork += 1;
    const rpc = this.endpoint();
    try {
      return await rpc.request<T>(method, params);
    } catch (error) {
      if (this.running?.rpc !== rpc) throw new RecogniserStopped(String(error));
      throw error;
    } finally {
      this.atWork -= 1;
      if (this.atWork === 0) {
        this.idle = setTimeout(() => void this.release(), this.idleMs);
        this.idle.unref?.();
      }
    }
  }

  prepare(model: SpeechFile): Promise<void> {
    return this.ask(WorkerMethods.prepare, model);
  }

  write(speech: SpeechToWrite): Promise<string> {
    return this.ask(WorkerMethods.write, speech);
  }

  async release(file?: string): Promise<void> {
    if (file !== undefined && file !== this.file) return;
    clearTimeout(this.idle);
    const { running } = this;
    this.running = undefined;
    if (!running) return;
    running.rpc.close('The speech process was ended');
    await running.process.kill();
  }
}
