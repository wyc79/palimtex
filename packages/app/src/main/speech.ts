/**
 * Speech in the main process, one for every window: the models on this computer, the process they
 * run in, and the system's word on the microphone. The window's page records and gets the words
 * back; a window's host (../host/dictation.ts) asks about models and the microphone. Nothing here
 * is sent anywhere: the one thing fetched is a model, when the person says so.
 */
import * as path from 'node:path';
import {
  speechModel,
  type SpeechAsked,
  type SpeechModelId,
  type SpeechModelsDto,
  type SpeechWritten,
} from '../shared/dictation.js';
import { ModelStore, type ModelStoreDeps } from '../speech/models.js';
import { RecogniserStopped, type Recogniser } from '../speech/recogniser.js';

export interface SpeechDeps {
  /** The app's data folder. */
  userDataPath: string;
  fetch: ModelStoreDeps['fetch'];
  recogniser: Recogniser;
  /** Something about a model changed: every window is told. */
  changed(models: SpeechModelsDto): void;
  log(line: string): void;
}

export class Speech {
  private readonly store: ModelStore;

  constructor(private readonly deps: SpeechDeps) {
    this.store = new ModelStore({
      folder: path.join(deps.userDataPath, 'speech-models'),
      fetch: deps.fetch,
      changed: () => void this.store.state().then(deps.changed),
      log: deps.log,
    });
  }

  get folder(): string {
    return this.store.folder;
  }

  models(): Promise<SpeechModelsDto> {
    return this.store.state();
  }

  /** Answered once the model is here, the download was stopped, or it failed (its `problem`). */
  async download(id: SpeechModelId): Promise<SpeechModelsDto> {
    await this.store.download(id);
    return this.store.state();
  }

  async cancel(id: SpeechModelId): Promise<void> {
    await this.store.cancel(id);
  }

  /** Off the disk at once; a model at work is let go of first. */
  async delete(id: SpeechModelId): Promise<SpeechModelsDto> {
    const file = await this.store.fileOf(id);
    if (file) await this.deps.recogniser.release(file);
    await this.store.delete(id);
    return this.store.state();
  }

  /** While the person speaks: starting takes seconds the first time. */
  async prepare(id: SpeechModelId): Promise<void> {
    const file = await this.store.fileOf(id);
    if (file)
      await this.deps.recogniser.prepare({ file, takesWords: takesWords(id) }).catch((error) => {
        // Said when there is something to write down.
        this.deps.log(`speech model ${id} did not start: ${String(error)}`);
      });
  }

  async write(
    sound: Float32Array,
    { model, language, words }: SpeechAsked,
  ): Promise<SpeechWritten> {
    const name = speechModel(model)?.name ?? 'The model';
    const file = await this.store.fileOf(model);
    if (!file)
      return {
        problem: `${name} is not on this computer any more. Download it again in Settings.`,
      };
    try {
      const text = await this.deps.recogniser.write({
        ...{ file, sound, language, words },
        takesWords: takesWords(model),
      });
      return { text };
    } catch (error) {
      this.deps.log(`speech model ${model} did not write: ${String(error)}`);
      return {
        problem:
          error instanceof RecogniserStopped
            ? `${name} stopped before it had written down what you said. Say it again, or choose another model in Settings.`
            : `${name} could not write down what you said. Try again, or choose another model in Settings.`,
      };
    }
  }
}

const takesWords = (id: SpeechModelId): boolean => speechModel(id)?.takesWords === true;
