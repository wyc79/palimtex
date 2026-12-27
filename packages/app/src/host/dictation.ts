/**
 * Dictation of PalimTeX's own in a window's host (0.2, experimental): the person's choice, what is
 * asked before the first words (a download, the microphone), the paper's words, and what the
 * Settings page shows and does. The page records (../workbench/dictation.ts); the main process has
 * the models (../main/speech.ts). The person's choice is theirs, never a project's.
 */
import { readFile } from 'node:fs/promises';
import { errorMessage } from '@palimtex/core';
import { currentPlatform } from '../platform/index.js';
import {
  DICTATION_SETTING,
  SPEECH_LANGUAGES,
  SPEECH_MODELS,
  dictationChoice,
  roomInWords,
  speechModel,
  type DictationBegun,
  type DictationChoice,
  type DictationPlace,
  type DictationSaid,
  type SpeechLanguage,
  type SpeechModel,
  type SpeechModelId,
  type SpeechModelsDto,
} from '../shared/dictation.js';
import {
  HostControlMethods,
  HostMethods,
  MainMethods,
  WorkbenchMethods,
  type HostInitParams,
} from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { OrdinaryWords } from '../speech/ordinary-words.js';
import { putWordsRight } from '../speech/put-right.js';
import { PaperWordsReader, type WordsHere } from './paper-words.js';
import type { ApiServices } from './vscode/index.js';
import { showMessage, withProgress } from './vscode/notifications.js';
import { hostLog } from './vscode/runtime.js';
import { ConfigurationTarget, ProgressLocation } from './vscode/types.js';

/** What the Settings page's Dictation section shows (the extension's `SettingsDictation`). */
export interface DictationSettings extends DictationChoice {
  models: {
    id: SpeechModelId;
    name: string;
    goodFor: string;
    size: string;
    source: string;
    licence: string;
    state: SpeechModelsDto['models'][number]['state'];
    /** The room it takes on the disk now. */
    onDisk: string;
    percent: number;
    problem?: string;
  }[];
  /** Those the chosen model writes. */
  languages: { id: SpeechLanguage; name: string }[];
  folder: string;
  /** The room all of them take together. */
  room: string;
}

type ModelJob = 'choose' | 'download' | 'cancel' | 'delete';

const percentOf = (onDisk: number, { bytes }: SpeechModel) => Math.floor((onDisk / bytes) * 100);

export class HostDictation {
  private readonly paper: PaperWordsReader | undefined;
  private words: Promise<WordsHere> | undefined;
  private ordinary: Promise<OrdinaryWords> | undefined;
  private readonly listeners = new Set<(models: SpeechModelsDto) => void>();

  constructor(
    private readonly services: Pick<ApiServices, 'commands' | 'configuration'>,
    init: Pick<HostInitParams, 'folders'>,
    private readonly workbench: RpcEndpoint,
    private readonly main: RpcEndpoint,
  ) {
    const folder = init.folders[0]?.path;
    this.paper = folder ? new PaperWordsReader(folder) : undefined;
    const { commands, configuration } = services;

    // Dictate, pressed on any box: false leaves it to the system's dictation (the extension's
    // review-prompts.ts).
    commands.registerBuiltin('palimtex.app.dictate', (at) => {
      if (this.choice().use === 'system') return false;
      workbench.notify(WorkbenchMethods.dictate, { at });
      return true;
    });
    workbench.handle(HostMethods.dictationBegin, (p: { at?: DictationPlace }) => this.begin(p.at));
    // Turned off, a model is not given the words either.
    workbench.handle(HostMethods.dictationWords, async () =>
      this.choice().putsRight ? (await this.wordsHere()).words : [],
    );
    workbench.handle(HostMethods.dictationSaid, (p: DictationSaid) => this.said(p));

    // The Settings page.
    commands.registerBuiltin('palimtex.app.dictation', () => this.settings());
    commands.registerBuiltin('palimtex.app.setDictation', (change) =>
      this.save(change as Partial<DictationChoice>),
    );
    commands.registerBuiltin('palimtex.app.speechModel', (job, id) =>
      this.doWith(job as ModelJob, id),
    );
    commands.registerBuiltin('palimtex.app.speechFolder', () =>
      main.request(MainMethods.speechFolder),
    );
    /** `listener` is called whenever what `palimtex.app.dictation` answers may have changed. */
    commands.registerBuiltin('palimtex.app.watchDictation', (listener) => {
      const tell = listener as () => void;
      this.listeners.add(tell);
      return { dispose: () => this.listeners.delete(tell) };
    });

    main.on(HostControlMethods.speechModels, (models: SpeechModelsDto) => this.changed(models));
    configuration.onDidChange.event((event) => {
      if (!event.affectsConfiguration(DICTATION_SETTING)) return;
      if (this.choice().use === 'system')
        workbench.notify(WorkbenchMethods.dictationStop, {
          why: 'Dictate uses the system’s dictation again, so PalimTeX stopped listening.',
        });
      void this.models().then((models) => this.changed(models));
    });
  }

  private changed(models: SpeechModelsDto): void {
    for (const listener of [...this.listeners]) listener(models);
  }

  private choice(): DictationChoice {
    return dictationChoice(this.services.configuration.inspect(DICTATION_SETTING).globalValue);
  }

  private save(change: Partial<DictationChoice>): Promise<void> | void {
    return this.services.configuration.update(
      DICTATION_SETTING,
      dictationChoice({ ...this.choice(), ...change }),
      ConfigurationTarget.Global,
    );
  }

  private models(): Promise<SpeechModelsDto> {
    return this.main.request<SpeechModelsDto>(MainMethods.speechModels);
  }

  private async stateOf(id: SpeechModelId) {
    return (await this.models()).models.find((one) => one.id === id)!;
  }

  // ---------------------------------------------------------------------------------------------
  // From a press on Dictate to the words

  /** Whether to listen now. If not, the person has been told why, and what to do. */
  private async begin(at?: DictationPlace): Promise<DictationBegun | undefined> {
    const { model: id, language, words: own } = this.choice();
    const model = speechModel(id)!;
    const { state, onDisk } = await this.stateOf(id);
    if (state === 'downloading') {
      void showMessage(
        'info',
        `${model.name} is still being downloaded (${percentOf(onDisk, model)} %). Press Dictate again once it is here.`,
        [],
      );
      return undefined;
    }
    if (state !== 'here') {
      // The page is free meanwhile: Dictate pressed again says how far it is.
      if (await this.asksToDownload(model)) void this.downloadShown(model);
      return undefined;
    }
    if (!(await this.main.request<boolean>(MainMethods.microphone))) {
      void this.tellNotAllowed();
      return undefined;
    }
    this.words = this.gather(own, at);
    return { model: id, language };
  }

  private async tellNotAllowed(): Promise<void> {
    const { allowIn, settingsUrl } = currentPlatform().microphone;
    const open = 'Open System Settings';
    const pressed = await showMessage('warning', 'PalimTeX may not use the microphone', [
      {
        detail: `Allow it in ${allowIn}, then press Dictate again. The system may want to open PalimTeX anew first.`,
      },
      ...(settingsUrl ? [open] : []),
    ]);
    if (pressed === open) await this.main.request(MainMethods.microphoneSettings);
  }

  private gather(own: readonly string[], at?: DictationPlace): Promise<WordsHere> {
    const none = { words: [...own], written: [] };
    if (!this.paper) return Promise.resolve(none);
    return this.paper.read(own, at).catch((error: unknown) => {
      // Without the paper's words, what was said is still written down.
      hostLog(`the paper's words could not be read: ${errorMessage(error)}`);
      return none;
    });
  }

  private wordsHere(): Promise<WordsHere> {
    return (this.words ??= this.gather(this.choice().words));
  }

  private async said({ text, spelledRight }: DictationSaid): Promise<string> {
    if (!this.choice().putsRight) return text;
    this.ordinary ??= ordinaryWords();
    const [{ words, written }, ordinary] = await Promise.all([this.wordsHere(), this.ordinary]);
    return putWordsRight(text, {
      words,
      written,
      isOrdinary: ordinary.test(new Set(spelledRight)),
    });
  }

  // ---------------------------------------------------------------------------------------------
  // The models

  private async asksToDownload(model: SpeechModel): Promise<boolean> {
    const { folder, models } = await this.models();
    const { onDisk } = models.find(({ id }) => id === model.id)!;
    const download = 'Download';
    const detail = [
      `${model.goodFor} It runs on this computer, and nothing you say leaves it.`,
      `${roomInWords(model.bytes)} from ${model.source}${onDisk > 0 ? `, of which ${roomInWords(onDisk)} is here already` : ''}. Licence: ${model.licence}.`,
      `It is kept in ${folder}. You can delete it in Settings, under Dictation.`,
    ].join('\n\n');
    return (
      (await showMessage('info', `Download ${model.name}?`, [
        { modal: true, detail },
        download,
      ])) === download
    );
  }

  private async download(id: SpeechModelId): Promise<boolean> {
    const done = await this.main.request<SpeechModelsDto>(MainMethods.speechDownload, { id });
    return done.models.some((one) => one.id === id && one.state === 'here');
  }

  /** From a press on Dictate: how far it is, over the paper, with Cancel. */
  private async downloadShown(model: SpeechModel): Promise<void> {
    const { id, name } = model;
    const isHere = await withProgress(
      {
        location: ProgressLocation.Notification,
        title: `Downloading ${name}`,
        cancellable: true,
      },
      async (progress, token) => {
        const listener = ({ models }: SpeechModelsDto) => {
          const state = models.find((one) => one.id === id);
          if (state?.state === 'downloading')
            progress.report({
              message: `${roomInWords(state.onDisk)} of ${roomInWords(model.bytes)}`,
            });
        };
        this.listeners.add(listener);
        token.onCancellationRequested(
          () => void this.main.request(MainMethods.speechCancel, { id }),
        );
        try {
          return await this.download(id);
        } finally {
          this.listeners.delete(listener);
        }
      },
    );
    const { problem } = await this.stateOf(id);
    if (isHere) void showMessage('info', `${name} is here. Press Dictate and speak.`, []);
    else if (problem)
      void showMessage('warning', `${name} was not downloaded`, [{ detail: problem }]);
  }

  private async doWith(job: ModelJob, given: unknown): Promise<void> {
    const model = speechModel(given);
    if (!model) return;
    const { id } = model;
    switch (job) {
      case 'choose': {
        const { state } = await this.stateOf(id);
        const isThere = state === 'here' || state === 'downloading';
        if (!isThere && !(await this.asksToDownload(model))) return;
        await this.save({ model: id });
        if (!isThere) void this.download(id);
        return;
      }
      case 'download':
        // The page shows how it goes; what goes wrong is said beside the model.
        if (await this.asksToDownload(model)) void this.download(id);
        return;
      case 'cancel':
        await this.main.request(MainMethods.speechCancel, { id });
        return;
      case 'delete': {
        const { use, model: chosen } = this.choice();
        const wasHere = (await this.stateOf(id)).state === 'here';
        const wasUsed = use === 'own' && chosen === id && wasHere;
        // Whoever listens in any window stops first: each hears of the changed choice.
        if (wasUsed) await this.save({ use: 'system' });
        await this.main.request(MainMethods.speechDelete, { id });
        if (wasUsed) {
          const words = `${model.name} was deleted, so Dictate uses the system’s dictation again.`;
          void showMessage('info', words, []);
        }
      }
    }
  }

  private async settings(): Promise<DictationSettings> {
    const choice = this.choice();
    const { folder, models } = await this.models();
    return {
      ...choice,
      models: SPEECH_MODELS.map((model) => {
        const { id, name, goodFor, bytes, source, licence } = model;
        const { state, onDisk, problem } = models.find((one) => one.id === id)!;
        return {
          ...{ id, name, goodFor, source, licence, state },
          size: roomInWords(bytes),
          onDisk: roomInWords(onDisk),
          percent: percentOf(onDisk, model),
          ...(problem ? { problem } : {}),
        };
      }),
      languages: speechModel(choice.model)!.languages.map((id) => ({
        id,
        name: SPEECH_LANGUAGES[id],
      })),
      folder,
      room: roomInWords(models.reduce((sum, { onDisk }) => sum + onDisk, 0)),
    };
  }
}

async function ordinaryWords(): Promise<OrdinaryWords> {
  const { wordList } = currentPlatform();
  return new OrdinaryWords(wordList ? await readFile(wordList, 'utf8').catch(() => '') : '');
}
