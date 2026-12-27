/**
 * Dictation of PalimTeX's own (0.2, experimental) with stand-ins for the microphone and the model:
 * from a press on Dictate to the words in the box, what is asked first, every way it does not
 * work in words, the models in Settings, the microphone for the window's own page alone. No
 * sound is recorded, no permission asked and nothing downloaded.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createComment } from '@palimtex/core';
import { HostDictation, type DictationSettings } from '../src/host/dictation.js';
import { PaperWordsReader } from '../src/host/paper-words.js';
import { ConfigurationService } from '../src/host/vscode/configuration.js';
import { ConfigurationTarget } from '../src/host/vscode/types.js';
import { setRuntime } from '../src/host/vscode/runtime.js';
import { CommandRegistry } from '../src/host/vscode/commands.js';
import { mayUse } from '../src/main/permissions.js';
import { platformFor } from '../src/platform/index.js';
import {
  DICTATION_SETTING,
  SPEECH_MODELS,
  type DictationShown,
  type SpeechModelState,
  type SpeechModelsDto,
} from '../src/shared/dictation.js';
import {
  HostControlMethods,
  HostMethods,
  MainMethods,
  WorkbenchMethods,
  type HostInitParams,
  type MessageParams,
} from '../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../src/shared/rpc.js';
import { Dictation, type DictationDeps } from '../src/workbench/dictation.js';
import { copyPaper } from './support/test-agent.js';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-dictation-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const BEGUN = { model: 'sensevoice-small', language: 'auto' } as const;
const SOUND = new Float32Array(16_000);

/** A box and its button, as the page and a view show them. */
function box() {
  const shown: DictationShown[] = [];
  const one = {
    shown,
    said: [] as string[],
    heard: [] as string[],
    inSight: true,
    isThere: true,
    isInSight: () => one.inSight,
    show: (now: DictationShown) => void shown.push(now),
    put: (said: string, heard: string) => {
      shown.push('off');
      if (one.isThere) one.said.push(said);
      one.heard.push(heard);
      return Promise.resolve(one.isThere);
    },
  };
  return one;
}

function page(change: Partial<DictationDeps> = {}) {
  const told: string[] = [];
  const unplaced: string[] = [];
  const mic = { isOn: false, end: () => {}, count: 0 };
  const deps: DictationDeps = {
    begin: () => Promise.resolve(BEGUN),
    record: (ended) => {
      mic.isOn = true;
      mic.count += 1;
      mic.end = ended;
      return Promise.resolve({
        stop: () => {
          mic.isOn = false;
          return Promise.resolve(SOUND);
        },
      });
    },
    prepare: () => undefined,
    wordsFor: () => Promise.resolve([]),
    write: () => Promise.resolve({ text: 'the quillin loss' }),
    spelledRight: () => ['the', 'loss'],
    putRight: ({ text }) => Promise.resolve(text.replace('quillin', 'Quillon')),
    tell: (words) => void told.push(words),
    unplaced: (said) => void unplaced.push(said),
    ...change,
  };
  return { dictation: new Dictation(deps), told, unplaced, mic };
}

describe('speaking into a box', () => {
  it('listens from one press to the next, then types what was said, put right', async () => {
    const { dictation, mic, told } = page();
    const comment = box();
    await dictation.press(() => comment);
    expect(comment.shown).toEqual(['listening']);
    expect(mic.isOn).toBe(true);
    await dictation.press(() => comment);
    expect(mic.isOn).toBe(false);
    expect(comment.shown).toEqual(['listening', 'writing', 'off']);
    expect(comment.said).toEqual(['the Quillon loss']);
    // What ⌘Z brings back first.
    expect(comment.heard).toEqual(['the quillin loss']);
    expect(told).toEqual([]);
    expect(dictation.isListening).toBe(false);
  });

  it('writes into the box spoken into, also when Dictate is pressed beside another', async () => {
    const { dictation, mic } = page();
    const [comment, message] = [box(), box()];
    await dictation.press(() => comment);
    await dictation.press(() => message);
    expect(comment.said).toEqual(['the Quillon loss']);
    expect(message.shown).toEqual([]);
    expect(mic.count).toBe(1);
  });

  it('turns the microphone off when its box is out of sight, it goes away or nobody stops it', async () => {
    vi.useFakeTimers();
    try {
      const { dictation, mic } = page();
      const comment = box();
      await dictation.press(() => comment);
      comment.inSight = false;
      await vi.advanceTimersByTimeAsync(600);
      expect(mic.isOn).toBe(false);
      expect(comment.said).toHaveLength(1);

      const next = box();
      await dictation.press(() => next);
      mic.end();
      await vi.advanceTimersByTimeAsync(0);
      expect(next.said).toHaveLength(1);

      const long = box();
      await dictation.press(() => long);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(mic.isOn).toBe(false);
      expect(long.said).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps what was said for the person when the box was closed meanwhile', async () => {
    const { dictation, unplaced } = page();
    const comment = box();
    await dictation.press(() => comment);
    comment.isThere = false;
    await dictation.stop();
    expect(unplaced).toEqual(['the Quillon loss']);
  });

  it('does not listen when it may not, and says nothing twice', async () => {
    const { dictation, mic, told } = page({ begin: () => Promise.resolve(undefined) });
    const comment = box();
    await dictation.press(() => comment);
    expect(mic.count).toBe(0);
    expect(comment.shown).toEqual(['off']);
    expect(told).toEqual([]);
    // The next press begins again.
    await dictation.press(() => comment);
    expect(comment.shown).toEqual(['off', 'off']);
  });

  it('pressed again before it listens, it does not begin', async () => {
    let answer: ((begun: typeof BEGUN) => void) | undefined;
    const { dictation, mic } = page({
      begin: () => new Promise((resolve) => (answer = resolve)),
    });
    const comment = box();
    const begins = dictation.press(() => comment);
    await dictation.press(() => comment);
    answer!(BEGUN);
    await begins;
    expect(mic.count).toBe(0);
    expect(comment.shown).toEqual(['off']);
  });

  it.each([
    ['no microphone', { record: () => Promise.reject(new Error('No microphone was found.')) }],
    ['the model failed', { write: () => Promise.resolve({ problem: 'It stopped.' }) }],
    ['nothing was said', { write: () => Promise.resolve({ text: '' }) }],
  ])('says so in words and gives the box back: %s', async (_name, change) => {
    const { dictation, told, mic } = page(change);
    const comment = box();
    await dictation.press(() => comment);
    await dictation.stop();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatch(/^(No microphone was found|It stopped|Nothing was heard)/);
    expect(comment.shown.at(-1)).toBe('off');
    expect(comment.said).toEqual([]);
    expect(mic.isOn).toBe(false);
  });

  it('types what the model wrote when the paper’s words cannot be had', async () => {
    const { dictation } = page({ putRight: () => Promise.reject(new Error('gone')) });
    const comment = box();
    await dictation.press(() => comment);
    await dictation.stop();
    expect(comment.said).toEqual(['the quillin loss']);
  });

  it('stops without writing when its model is deleted or the choice changes', async () => {
    const { dictation, told, mic } = page();
    dictation.drop('Not listening anyway.');
    expect(told).toEqual([]);
    const comment = box();
    await dictation.press(() => comment);
    dictation.drop('Dictate uses the system’s dictation again.');
    expect(mic.isOn).toBe(false);
    expect(comment.shown.at(-1)).toBe('off');
    expect(comment.said).toEqual([]);
    expect(told).toEqual(['Dictate uses the system’s dictation again.']);
    // While it writes: what comes after that is not typed.
    let written: ((_: { text: string }) => void) | undefined;
    const slow = page({ write: () => new Promise((resolve) => (written = resolve)) });
    const other = box();
    await slow.dictation.press(() => other);
    const stopping = slow.dictation.stop();
    await vi.waitFor(() => expect(written).toBeDefined());
    expect(other.shown.at(-1)).toBe('writing');
    slow.dictation.drop('Its model was deleted.');
    written!({ text: 'too late' });
    await stopping;
    expect(other.said).toEqual([]);
  });
});

describe('the microphone', () => {
  const page = 'palimtex-app://workbench/index.html?folder=x';
  it('is for the window’s own page alone, and never the camera', () => {
    const asked = { url: page, isMainFrame: true, media: ['audio'] };
    expect(mayUse('media', asked)).toBe(true);
    for (const refused of [
      { ...asked, url: 'palimtex-webview://w1x3/index.html' },
      { ...asked, url: 'https://example.org/' },
      { ...asked, url: 'palimtex-app://workbench.example.org/' },
      { ...asked, url: undefined },
      { ...asked, isMainFrame: false },
      { ...asked, media: ['audio', 'video'] },
      { ...asked, media: ['video'] },
      { ...asked, media: [] },
    ])
      expect(mayUse('media', refused), JSON.stringify(refused)).toBe(false);
    // As without a rule.
    expect(mayUse('clipboard-read', { ...asked, isMainFrame: false })).toBe(true);
    expect(mayUse('deprecated-sync-clipboard-read', asked)).toBe(false);
  });

  it('is asked for once on a Mac; Windows has a switch and asks nobody', async () => {
    const system = (status: string, says = false) => ({
      asked: 0,
      getMediaAccessStatus: () => status,
      askForMediaAccess() {
        this.asked += 1;
        return Promise.resolve(says);
      },
    });
    const mac = platformFor('darwin').microphone;
    const first = system('not-determined', true);
    expect(await mac.mayUse(first)).toBe(true);
    expect(first.asked).toBe(1);
    for (const [status, may] of [
      ['granted', true],
      ['denied', false],
      ['restricted', false],
    ] as const) {
      const later = system(status, !may);
      expect(await mac.mayUse(later), status).toBe(may);
      expect(later.asked, status).toBe(0);
    }
    expect(mac.allowIn).toBe('System Settings > Privacy & Security > Microphone');
    const windows = platformFor('win32').microphone;
    expect(await windows.mayUse(system('denied'))).toBe(false);
    expect(await windows.mayUse(system('unknown'))).toBe(true);
  });
});

const open: ConfigurationService[] = [];
afterEach(() => open.splice(0).forEach((one) => one.dispose()));

/** A window's host with stand-ins for the page and the main process. */
function host(folder?: string) {
  const [hostSide, pageSide] = memoryTransportPair();
  const [hostMain, mainSide] = memoryTransportPair();
  const workbench = new RpcEndpoint(hostSide);
  const window = new RpcEndpoint(pageSide);
  const main = new RpcEndpoint(mainSide);
  const mainForHost = new RpcEndpoint(hostMain);
  const messages: MessageParams[] = [];
  const answers: (number | undefined)[] = [];
  const jobs: string[] = [];
  const pressed: unknown[] = [];
  const stopped: string[] = [];
  const now = {
    models: SPEECH_MODELS.map(({ id }): SpeechModelState => ({ id, state: 'none', onDisk: 0 })),
    microphone: true,
    download: undefined as (() => void) | undefined,
  };
  const dto = (): SpeechModelsDto => ({ folder: '/data/speech-models', models: now.models });
  const set = (id: string, change: Partial<SpeechModelState>) => {
    now.models = now.models.map((one) => (one.id === id ? { ...one, ...change } : one));
    main.notify(HostControlMethods.speechModels, dto());
  };
  main.handle(MainMethods.messageBox, (p: MessageParams) => {
    messages.push(p);
    return answers.shift();
  });
  window.handle(WorkbenchMethods.showMessage, (p: MessageParams) => {
    messages.push(p);
    return answers.shift();
  });
  window.on(WorkbenchMethods.dictate, (p: { at?: unknown }) => pressed.push(p.at));
  window.on(WorkbenchMethods.dictationStop, (p: { why: string }) => stopped.push(p.why));
  main.handle(MainMethods.speechModels, dto);
  main.handle(MainMethods.speechDownload, async ({ id }: { id: string }) => {
    jobs.push(`download ${id}`);
    set(id, { state: 'downloading', onDisk: 1e8 });
    await new Promise<void>((resolve) => (now.download = resolve));
    return dto();
  });
  main.handle(MainMethods.speechCancel, ({ id }: { id: string }) => void jobs.push(`cancel ${id}`));
  main.handle(MainMethods.speechDelete, ({ id }: { id: string }) => {
    jobs.push(`delete ${id}`);
    set(id, { state: 'none', onDisk: 0 });
    return dto();
  });
  main.handle(MainMethods.microphone, () => now.microphone);
  main.handle(MainMethods.microphoneSettings, () => void jobs.push('microphone settings'));
  main.handle(MainMethods.speechFolder, () => void jobs.push('folder'));

  const settingsFile = path.join(fs.mkdtempSync(path.join(temp, 'data-')), 'settings.json');
  const configuration = new ConfigurationService({}, settingsFile, undefined);
  open.push(configuration);
  const choose = (choice: Record<string, unknown>) =>
    configuration.update(DICTATION_SETTING, choice, ConfigurationTarget.Global);
  const commands = new CommandRegistry();
  const init = { folders: folder ? [{ name: 'paper', path: folder }] : [] };
  setRuntime({
    workbench,
    main: mainForHost,
    init: { idPrefix: 't1x', ...init } as unknown as HostInitParams,
    contributions: {} as never,
  });
  new HostDictation({ commands, configuration }, init, workbench, mainForHost);
  return {
    ...{ window, messages, answers, jobs, pressed, stopped, now, set, choose, commands },
    settings: () => commands.execute<DictationSettings>('palimtex.app.dictation'),
    begin: (at?: unknown) => window.request(HostMethods.dictationBegin, { at }),
  };
}

const ID = 'sensevoice-small';

describe('a press on Dictate', () => {
  it('is the system’s as long as the person has not chosen otherwise', async () => {
    const { commands, choose, pressed } = host();
    expect(await commands.execute('palimtex.app.dictate')).toBe(false);
    await choose({ use: 'own' });
    expect(await commands.execute('palimtex.app.dictate', { file: 'a.tex' })).toBe(true);
    await vi.waitFor(() => expect(pressed).toEqual([{ file: 'a.tex' }]));
  });

  it('asks for the download first, with its size, source and place, and shows how it goes', async () => {
    const { begin, messages, answers, jobs, now, set, choose } = host();
    await choose({ use: 'own' });
    answers.push(undefined);
    expect(await begin()).toBeUndefined();
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      modal: true,
      message: 'Download SenseVoice Small?',
      items: ['Download'],
    });
    for (const said of ['253 MB', 'huggingface.co', '/data/speech-models', 'on this computer'])
      expect(messages[0]!.detail).toContain(said);
    expect(jobs).toEqual([]);

    answers.push(0);
    // It does not listen by itself afterwards: the person presses again.
    expect(await begin()).toBeUndefined();
    await vi.waitFor(() => expect(jobs).toEqual([`download ${ID}`]));
    // Pressed meanwhile: how far it is, and no second download.
    expect(await begin()).toBeUndefined();
    expect(messages.at(-1)!.message).toMatch(/still being downloaded \(39 %\)/);
    set(ID, { state: 'here', onDisk: 252_684_608 });
    now.download!();
    await vi.waitFor(() =>
      expect(messages.at(-1)!.message).toBe('SenseVoice Small is here. Press Dictate and speak.'),
    );
    expect(await begin()).toEqual({ model: ID, language: 'auto' });
  });

  it('says why a download failed', async () => {
    const { begin, messages, answers, now, set, choose, jobs } = host();
    await choose({ use: 'own' });
    answers.push(0);
    await begin();
    await vi.waitFor(() => expect(jobs).toHaveLength(1));
    set(ID, { state: 'part', problem: 'The download stopped.' });
    now.download!();
    await vi.waitFor(() =>
      expect(messages.at(-1)).toMatchObject({
        message: 'SenseVoice Small was not downloaded',
        detail: 'The download stopped.',
      }),
    );
  });

  it('says where to allow the microphone when it may not be used', async () => {
    const { begin, messages, answers, now, set, choose, jobs } = host();
    await choose({ use: 'own' });
    set(ID, { state: 'here', onDisk: 252_684_608 });
    now.microphone = false;
    answers.push(0);
    expect(await begin()).toBeUndefined();
    await vi.waitFor(() => expect(messages).toHaveLength(1));
    expect(messages[0]!.message).toBe('PalimTeX may not use the microphone');
    // Not the app's own Settings, which has a button of that name.
    if (process.platform !== 'linux') expect(messages[0]!.items).toEqual(['Open System Settings']);
    expect(messages[0]!.detail).toMatch(/^Allow it in .+, then press Dictate again\./);
    if (process.platform === 'darwin')
      await vi.waitFor(() => expect(jobs).toEqual(['microphone settings']));
  });
});

describe('the models in Settings', () => {
  it('shows each with its size and state, and a language only where one is written', async () => {
    const { settings, set } = host();
    expect(await settings()).toMatchObject({
      use: 'system',
      model: ID,
      language: 'auto',
      putsRight: true,
      words: [],
      folder: '/data/speech-models',
      room: '0 MB',
    });
    set(ID, { state: 'part', onDisk: 1e8 });
    const { models, room, languages } = await settings();
    expect(models.find(({ id }) => id === ID)).toMatchObject({
      name: 'SenseVoice Small',
      size: '253 MB',
      state: 'part',
      onDisk: '100 MB',
      percent: 39,
    });
    expect(room).toBe('100 MB');
    expect(languages.map(({ name }) => name)).toContain('Chinese');
    expect(languages.map(({ name }) => name)).not.toContain('Greek');
  });

  it('downloads only after a yes, cancels, and shows the folder', async () => {
    const { commands, answers, jobs } = host();
    answers.push(undefined);
    await commands.execute('palimtex.app.speechModel', 'download', ID);
    expect(jobs).toEqual([]);
    answers.push(0);
    await commands.execute('palimtex.app.speechModel', 'download', ID);
    await commands.execute('palimtex.app.speechModel', 'cancel', ID);
    await commands.execute('palimtex.app.speechFolder');
    expect(jobs).toEqual([`download ${ID}`, `cancel ${ID}`, 'folder']);
    await commands.execute('palimtex.app.speechModel', 'delete', 'another');
    expect(jobs).toHaveLength(3);
  });

  it('goes back to the system’s dictation when the model in use is deleted, and says so', async () => {
    const { commands, choose, set, jobs, messages, stopped, settings } = host();
    await choose({ use: 'own' });
    set(ID, { state: 'here', onDisk: 252_684_608 });
    await commands.execute('palimtex.app.speechModel', 'delete', ID);
    expect(jobs).toEqual([`delete ${ID}`]);
    expect((await settings()).use).toBe('system');
    await vi.waitFor(() => expect(stopped).toHaveLength(1));
    await vi.waitFor(() =>
      expect(messages.at(-1)!.message).toBe(
        'SenseVoice Small was deleted, so Dictate uses the system’s dictation again.',
      ),
    );
    // One that is not in use: nothing to say.
    set(ID, { state: 'part', onDisk: 10 });
    await commands.execute('palimtex.app.speechModel', 'delete', ID);
    expect(messages).toHaveLength(1);
  });

  it('tells the page of every change until it is closed', async () => {
    const { commands, set } = host();
    let told = 0;
    const watching = await commands.execute<{ dispose(): void }>(
      'palimtex.app.watchDictation',
      () => (told += 1),
    );
    set(ID, { state: 'downloading', onDisk: 1 });
    await vi.waitFor(() => expect(told).toBe(1));
    watching.dispose();
    set(ID, { state: 'here', onDisk: 2 });
    await commands.execute('palimtex.app.dictation');
    expect(told).toBe(1);
  });
});

describe('the words of the paper in the window', () => {
  let paper: string;
  beforeEach(() => {
    paper = copyPaper(fs.mkdtempSync(path.join(temp, 'paper-')), { reviewed: true });
    fs.writeFileSync(
      path.join(paper, 'main.tex'),
      String.raw`\documentclass{article}
\newcommand{\method}{Tidefold}
\author{Ama Oyelaran}
\begin{document}
\method{} is a method. Quillan is written so here.
\input{results}
\end{document}`,
    );
    fs.writeFileSync(path.join(paper, 'results.tex'), 'The HALDEN-3 set.\n\\newacronym{q}{QLN}{x}');
  });

  it('are read from the document a file belongs to, with who commented and the person’s own first', async () => {
    for (const actor of [
      { kind: 'human', name: 'Rosalind Achterberg' },
      { kind: 'agent', name: 'Helperbot' },
    ] as const)
      createComment(paper, actor, {
        anchor: { relPath: 'main.tex', from: 100, to: 108 },
        body: 'See',
      });
    const reader = new PaperWordsReader(paper);
    const { words, written, people, own } = await reader.read(['Quillon', 'QLN'], {
      file: 'results.tex',
    });
    expect(words[0]).toBe('Quillon');
    for (const word of ['Tidefold', 'QLN', 'Oyelaran', 'Achterberg']) expect(words).toContain(word);
    expect(words).not.toContain('Helperbot');
    expect(words.length).toBeLessThanOrEqual(30);
    // The paper writes this one itself.
    expect(written).toContain('Quillan');
    // Who is a person, and what of the person's own list is not declared by the paper.
    for (const name of ['Ama', 'Oyelaran', 'Achterberg']) expect(people).toContain(name);
    for (const term of ['Tidefold', 'QLN']) expect(people).not.toContain(term);
    expect(own).toEqual(['Quillon']);
  });

  it('are used on what was said, unless the person turned that off', async () => {
    const { window, choose, set, begin } = host(paper);
    await choose({ use: 'own', words: ['Quillon'] });
    set(ID, { state: 'here', onDisk: 252_684_608 });
    await begin({ file: 'main.tex' });
    const say = (text: string) =>
      window.request<string>(HostMethods.dictationSaid, { text, spelledRight: ['the', 'loss'] });
    // The person's own word, a term of the paper, and a person: only their very letters.
    expect(await say('the Quillin loss of tidefolt by oyelaran and Oyelaren')).toBe(
      'the Quillon loss of Tidefold by Oyelaran and Oyelaren',
    );
    const given = () => window.request<string[]>(HostMethods.dictationWords);
    expect((await given()).slice(0, 2)).toEqual(['Quillon', 'Tidefold']);
    await choose({ use: 'own', words: ['Quillon'], putsRight: false });
    expect(await say('the Quillin loss')).toBe('the Quillin loss');
    expect(await given()).toEqual([]);
  });
});
