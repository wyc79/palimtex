/**
 * The Agent tab's side in the host: one conversation at a time with the built-in agent, kept
 * across rounds and restarts until the person starts a new one (or asks for a new one each
 * round). Send to Agent's requests and typed messages go out one after another; those sent
 * before anybody signed in wait until somebody has.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  errorMessage,
  findProjectRoot,
  hasProjectConfig,
  importPaperNotes,
  readPaperInstructions,
  readPaperNotes,
  removePaperNote,
  savePaperNote,
  updatePaperNote,
  writePaperInstructions,
  type PaperNote,
} from '@palimtex/core';
import {
  NO_HELPERS,
  SAME_MODEL,
  type AgentCalls,
  type AgentConversationDto,
  type AgentItem,
  type AgentMemoryDto,
  type AgentModelDto,
  type AgentNoteDto,
  type AgentPaperNotesDto,
  type AgentRequestRef,
  type AgentShown,
  type AgentSignInDto,
  type AgentStateDto,
  type AgentWaiting,
} from '../shared/agent.js';
import { Conversation, ConversationStore } from './conversations.js';
import type { AgentEngine, AgentTool, EngineEvent, EngineSession } from './engine.js';
import { createDelegateTool } from './helpers.js';
import {
  BASE_INSTRUCTIONS,
  addedInstructions,
  messagePrompt,
  modelsInUse,
  requestPrompt,
  requestText,
} from './prompt.js';

/** Streamed words are told to the page at most this often. */
const TELL_EVERY_MS = 40;

export interface AgentSettings {
  sendTo: 'chat' | 'terminal';
  rounds: 'continue' | 'new';
  model: string | undefined;
  /** The sub-agents' model; the main one when not chosen, or no sub-agents (`NO_HELPERS`). */
  helper: string | undefined;
}

export interface AgentServiceOptions {
  /** The window's folder. */
  folder: string;
  /** The app's data for this paper's agent. */
  dataDir: string;
  /** The person's instructions for every paper (a plain file in the app's data). */
  instructionsFile: string;
  loadEngine(): Promise<AgentEngine>;
  createTools(root: string, onNotesChanged: () => void): AgentTool[];
  /** Set a paper up for review, asking the person first; false when they would rather not. */
  setUp(root: string): Promise<boolean>;
  readSettings(): AgentSettings;
  writeSetting<K extends keyof AgentSettings>(key: K, value: AgentSettings[K]): Promise<void>;
  openPage(url: string): void;
  /** Show a comment or suggestion in the paper. */
  showItem(root: string, id: string): Promise<boolean>;
  /** Give a recorded request to an agent in the Terminal tab. */
  sendToTerminal(root: string, request: AgentRequestRef): Promise<void>;
  /** The person's name, for the notes they write. */
  personName(): string;
  tellState(state: AgentStateDto): void;
  /** One item added or changed, without the rest of the state. */
  tellItem(item: AgentItem): void;
  tellMemory(): void;
  log(message: string): void;
}

interface Queued extends AgentWaiting {
  prompt: string;
}

/** A sign-in under way in the browser. */
interface SigningIn {
  dto: AgentSignInDto;
  stop: AbortController;
  /** Takes the address the browser ended on, once the sign-in asks for it. */
  give?: (address: string) => void;
}

/** The session open with the engine, and what it was opened for. */
interface OpenSession {
  conversation: string;
  model: string;
  tools: readonly AgentTool[];
  session: EngineSession;
}

export class AgentService implements AgentCalls {
  private readonly store: ConversationStore;
  private conversation: Conversation;
  private waiting: Queued[];
  private engine: Promise<AgentEngine> | undefined;
  private session: OpenSession | undefined;
  private running: { stopped: boolean } | undefined;
  private runEnded: Promise<void> = Promise.resolve();
  private status: string | undefined;
  private signingIn: SigningIn | undefined;
  private tellTimer: ReturnType<typeof setTimeout> | undefined;
  private untold: AgentItem | undefined;
  private telling = false;
  private tellAgain = false;
  private disposed = false;

  constructor(private readonly options: AgentServiceOptions) {
    this.store = new ConversationStore(options.dataDir);
    this.conversation = this.store.latest() ?? this.store.start();
    this.closeLeftovers(this.conversation);
    this.waiting = this.store.readWaiting().map((entry) => ({
      ...entry,
      prompt: entry.request ? requestPrompt(entry.request) : entry.text,
    }));
  }

  /** The PalimTeX project: the window's folder, or the one it is in. */
  get root(): string {
    return findProjectRoot(this.options.folder) ?? this.options.folder;
  }

  // -------------------------------------------------------------------------------------------
  // What the page shows.

  async state(): Promise<AgentStateDto> {
    let engine: Pick<AgentStateDto, 'accounts' | 'signInWays' | 'models' | 'model' | 'problem'> = {
      accounts: [],
      signInWays: [],
      models: [],
    };
    try {
      const loaded = await this.loadEngine();
      const models = await loaded.models();
      engine = {
        accounts: await loaded.accounts(),
        signInWays: [...loaded.signInWays],
        models,
        model: chosenModel(loaded, models, this.options.readSettings().model),
      };
    } catch (error) {
      this.options.log(
        `agent: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      engine = { ...engine, problem: `The agent could not start: ${errorMessage(error)}` };
    }
    // The conversation as it is now, not as it was before the engine answered.
    const settings = this.options.readSettings();
    return {
      ...engine,
      sendTo: settings.sendTo,
      rounds: settings.rounds,
      helper: chosenHelper(engine.models, settings.helper),
      conversation: this.conversation.toDto(),
      items: this.conversation.items,
      waiting: this.waiting.map(({ id, text, request }) => ({
        id,
        text,
        ...(request ? { request } : {}),
      })),
      running: this.running !== undefined,
      ...(this.status ? { status: this.status } : {}),
      ...(this.signingIn ? { signIn: this.signingIn.dto } : {}),
    };
  }

  private loadEngine(): Promise<AgentEngine> {
    this.engine ??= this.options.loadEngine().catch((error: unknown) => {
      this.engine = undefined; // tried again the next time it is asked for
      throw error;
    });
    return this.engine;
  }

  /** Tell the page, one state after another; asked again meanwhile, once more after. */
  private tell(): void {
    this.tellAgain = true;
    if (this.telling) return;
    this.telling = true;
    void (async () => {
      try {
        while (this.tellAgain && !this.disposed) {
          this.tellAgain = false;
          const state = await this.state();
          if (!this.disposed) this.options.tellState(state);
        }
      } finally {
        this.telling = false;
      }
    })();
  }

  private put(item: AgentItem): void {
    this.flushUntold();
    this.conversation.put(item);
    this.options.tellItem(item);
  }

  /** Words as they come: shown soon, kept once they are all there. */
  private putPartial(item: AgentItem): void {
    this.conversation.put(item, false);
    this.untold = item;
    this.tellTimer ??= setTimeout(() => this.flushUntold(), TELL_EVERY_MS);
  }

  private flushUntold(): void {
    clearTimeout(this.tellTimer);
    this.tellTimer = undefined;
    const item = this.untold;
    this.untold = undefined;
    if (item) this.options.tellItem(item);
  }

  // -------------------------------------------------------------------------------------------
  // Sending.

  /** A message typed in the chat. */
  send(text: string, shown?: AgentShown): void {
    const message = text.trim();
    if (!message) return;
    this.enqueue({ id: randomUUID(), text: message, prompt: messagePrompt(message, shown) });
  }

  /** A Send to Agent request, recorded in the paper's history; goes out by itself. */
  sendRequest(request: AgentRequestRef): void {
    this.enqueue({
      id: randomUUID(),
      text: requestText(request),
      request,
      prompt: requestPrompt(request),
    });
  }

  private enqueue(entry: Queued): void {
    this.waiting.push(entry);
    this.keepWaiting();
    this.tell();
    this.sendNext();
  }

  /** Take back something not sent yet (a request stays recorded in the review). */
  takeBack(id: string): void {
    this.waiting = this.waiting.filter((entry) => entry.id !== id);
    this.keepWaiting();
    this.tell();
  }

  /** Send what waits (after a restart the person says when). */
  sendWaiting(): void {
    this.sendNext();
  }

  private keepWaiting(): void {
    this.store.writeWaiting(
      this.waiting.map(({ id, text, request }) => ({ id, text, ...(request ? { request } : {}) })),
    );
  }

  private sendNext(): void {
    if (this.running || this.waiting.length === 0) return;
    const run = { stopped: false };
    this.running = run;
    this.runEnded = this.runWaiting(run).catch((error: unknown) => {
      this.options.log(
        `agent run: ${error instanceof Error ? (error.stack ?? '') : String(error)}`,
      );
    });
  }

  private async runWaiting(run: { stopped: boolean }): Promise<void> {
    try {
      while (this.waiting.length > 0 && !run.stopped) {
        const settings = this.options.readSettings();
        let engine: AgentEngine;
        let model: string | undefined;
        try {
          engine = await this.loadEngine();
          const models = await engine.models();
          model = chosenModel(engine, models, settings.model);
          const main = models.find((candidate) => candidate.id === model);
          this.inUse = main ? modelsInUse(main, this.helperModel(engine, models)) : '';
        } catch {
          return; // the state says why; what waits stays
        }
        if (!model || run.stopped) return; // nobody is signed in: it waits
        const next = this.waiting.shift();
        if (!next) return;
        this.keepWaiting();
        if (next.request && settings.rounds === 'new' && this.conversation.items.length > 0)
          this.startConversation();
        this.conversation.put({
          id: next.id,
          at: new Date().toISOString(),
          kind: 'person',
          text: next.text,
          ...(next.request ? { request: next.request } : {}),
        });
        this.tell();
        await this.runOne(engine, model, next.prompt, run);
      }
    } finally {
      if (this.running === run) this.running = undefined;
      this.status = undefined;
      this.tell();
    }
  }

  private async runOne(
    engine: AgentEngine,
    model: string,
    prompt: string,
    run: { stopped: boolean },
  ): Promise<void> {
    const steps = new Map<string, AgentItem & { kind: 'step' }>();
    let saying: (AgentItem & { kind: 'agent' }) | undefined;
    const now = () => new Date().toISOString();
    const endSaying = () => {
      if (saying) this.put({ ...saying, text: saying.text.trim() });
      saying = undefined;
    };
    const onEvent = (event: EngineEvent) => {
      switch (event.type) {
        case 'text':
          if (!saying && !event.delta.trim()) return;
          saying ??= { id: randomUUID(), at: now(), kind: 'agent', text: '' };
          saying = { ...saying, text: saying.text + event.delta };
          this.putPartial(saying);
          return;
        case 'textEnd':
          endSaying();
          return;
        case 'stepStart': {
          endSaying();
          const step = {
            id: randomUUID(),
            at: now(),
            kind: 'step' as const,
            tool: event.tool,
            text: this.doing(event.tool, event.args),
            state: 'running' as const,
            ...(this.tool(event.tool)?.notable ? { notable: true } : {}),
          };
          steps.set(event.callId, step);
          this.put(step);
          return;
        }
        case 'stepEnd': {
          const step = steps.get(event.callId);
          if (!step) return;
          steps.delete(event.callId);
          this.put({
            ...step,
            text: event.done ?? step.text,
            state: event.failed ? 'failed' : 'done',
            ...(event.failed ? { detail: event.text } : {}),
          });
          return;
        }
        case 'status':
          this.status = event.text;
          this.tell();
      }
    };

    let outcome;
    try {
      const session = await this.openSession(engine, model);
      outcome = run.stopped ? { outcome: 'stopped' as const } : await session.run(prompt, onEvent);
      if (session.ref) this.conversation.setRef(session.ref);
    } catch (error) {
      outcome = { outcome: 'failed' as const, problem: errorMessage(error) };
    }
    endSaying();
    for (const step of steps.values()) this.put({ ...step, state: 'failed', detail: 'Stopped.' });
    if (outcome.outcome === 'stopped') {
      this.put({
        id: randomUUID(),
        at: now(),
        kind: 'notice',
        tone: 'info',
        text: 'Stopped.',
        action: 'continue',
      });
    } else if (outcome.outcome === 'failed') {
      this.put({
        id: randomUUID(),
        at: now(),
        kind: 'notice',
        tone: 'error',
        text: outcome.problem ?? 'The agent stopped without saying why.',
        action: outcome.signInAgain ? 'signIn' : 'continue',
      });
      run.stopped = true; // what still waits would fail the same way
    }
  }

  /** The models at work in this round, for the agent to know. */
  private inUse = '';

  /** The model sub-agents run on; none when they are turned off. */
  private helperModel(
    engine: AgentEngine,
    models: readonly AgentModelDto[],
  ): AgentModelDto | undefined {
    const { model, helper } = this.options.readSettings();
    const chosen = chosenHelper(models, helper);
    const id = chosen === SAME_MODEL ? chosenModel(engine, models, model) : chosen;
    return models.find((candidate) => candidate.id === id);
  }

  private ownTools: AgentTool[] | undefined;
  private withHelpers: AgentTool[] | undefined;

  /** What the agent can do: handing work to sub-agents too, unless the person turned them off. */
  private tools(engine: AgentEngine): AgentTool[] {
    this.ownTools ??= this.options.createTools(this.root, () => this.options.tellMemory());
    const own = this.ownTools;
    if (this.options.readSettings().helper === NO_HELPERS) return own;
    this.withHelpers ??= [
      ...own,
      createDelegateTool({
        engine,
        tools: own,
        added: () => this.added(),
        model: async () => {
          const used = this.helperModel(engine, await engine.models());
          if (!used) throw new Error('Nobody is signed in to a model for sub-agents.');
          return used;
        },
      }),
    ];
    return this.withHelpers;
  }

  private tool(name: string): AgentTool | undefined {
    return (this.withHelpers ?? this.ownTools)?.find((candidate) => candidate.name === name);
  }

  private doing(name: string, args: Record<string, unknown>): string {
    try {
      return this.tool(name)?.doing(args) ?? name;
    } catch {
      return name;
    }
  }

  private async openSession(engine: AgentEngine, model: string): Promise<EngineSession> {
    const open = this.session;
    const tools = this.tools(engine);
    if (
      open &&
      open.conversation === this.conversation.id &&
      open.model === model &&
      open.tools === tools
    )
      return open.session;
    this.closeSession();
    const session = await engine.open({
      ref: this.conversation.ref,
      model,
      tools,
      instructions: () => ({
        base: BASE_INSTRUCTIONS,
        added: [this.inUse, this.added()].filter(Boolean).join('\n\n'),
      }),
    });
    this.session = { conversation: this.conversation.id, model, tools, session };
    return session;
  }

  private closeSession(): void {
    this.session?.session.close();
    this.session = undefined;
  }

  async stop(): Promise<void> {
    if (!this.running) return;
    this.running.stopped = true;
    await this.session?.session.stop();
    await this.runEnded;
  }

  // -------------------------------------------------------------------------------------------
  // Conversations.

  private startConversation(): void {
    this.closeSession();
    this.conversation = this.store.start();
  }

  async newConversation(): Promise<void> {
    await this.stop();
    if (this.conversation.items.length > 0) this.startConversation();
    this.tell();
  }

  conversations(): AgentConversationDto[] {
    return this.store.list();
  }

  async openConversation(id: string): Promise<void> {
    if (id === this.conversation.id) return;
    const conversation = this.store.open(id);
    if (!conversation) throw new Error('That conversation is no longer there.');
    await this.stop();
    this.closeSession();
    this.closeLeftovers(conversation);
    this.conversation = conversation;
    this.tell();
  }

  /** Steps that were running when the app was closed did not finish. */
  private closeLeftovers(conversation: Conversation): void {
    for (const item of [...conversation.items]) {
      if (item.kind === 'step' && item.state === 'running')
        conversation.put({ ...item, state: 'failed', detail: 'PalimTeX was closed.' }, false);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Accounts and settings.

  async signInWithKey(wayId: string, key: string, plan?: string): Promise<void> {
    const engine = await this.loadEngine();
    const way = engine.signInWays.find((candidate) => candidate.id === wayId);
    if (way?.method !== 'key') throw new Error('No such way to sign in.');
    if (!key.trim()) throw new Error('Paste the key first.');
    await engine.signInWithKey(way, key, plan);
    await this.accountsChanged(engine, way.provider);
  }

  /** Sign in in the browser; resolves once it is done, given up or failed. */
  async signIn(wayId: string): Promise<void> {
    const engine = await this.loadEngine();
    const way = engine.signInWays.find((candidate) => candidate.id === wayId);
    if (way?.method !== 'account') throw new Error('No such way to sign in.');
    this.cancelSignIn();
    const stop = new AbortController();
    const current: SigningIn = {
      dto: { way: way.id, name: way.name, wantsAddress: false },
      stop,
    };
    this.signingIn = current;
    const change = (dto: Partial<AgentSignInDto>) => {
      current.dto = { ...current.dto, ...dto };
      this.tell();
    };
    this.tell();
    try {
      await engine.signIn(way, {
        signal: stop.signal,
        openPage: (url, code) => {
          change({ url, code });
          this.options.openPage(url);
        },
        askAddress: (signal) =>
          new Promise<string>((resolve, reject) => {
            const given = [stop.signal, ...(signal ? [signal] : [])];
            const giveUp = () => reject(new Error('Not needed any more.'));
            for (const one of given) one.addEventListener('abort', giveUp, { once: true });
            current.give = resolve;
            change({ wantsAddress: true });
          }),
      });
    } catch (error) {
      if (!stop.signal.aborted) throw error;
      return;
    } finally {
      if (this.signingIn === current) this.signingIn = undefined;
      this.tell();
    }
    await this.accountsChanged(engine, way.provider);
  }

  giveSignInAddress(address: string): void {
    this.signingIn?.give?.(address.trim());
  }

  cancelSignIn(): void {
    this.signingIn?.stop.abort();
    this.signingIn = undefined;
    this.tell();
  }

  async signOut(provider: string): Promise<void> {
    await this.stop();
    this.closeSession();
    await (await this.loadEngine()).signOut(provider);
    this.tell();
  }

  /** Someone signed in: use that account unless the model chosen still works, and send what waits. */
  private async accountsChanged(engine: AgentEngine, provider: string): Promise<void> {
    this.closeSession();
    const models = await engine.models();
    const chosen = this.options.readSettings().model;
    if (!models.some((model) => model.id === chosen)) {
      const ofAccount = models.filter((model) => model.provider === provider);
      await this.options.writeSetting('model', engine.defaultModel(ofAccount));
    }
    this.tell();
    this.sendNext();
  }

  async setModel(model: string): Promise<void> {
    await this.options.writeSetting('model', model);
    this.tell();
  }

  /** The sub-agents' model: one of the models, `SAME_MODEL` or `NO_HELPERS`. */
  async setHelper(helper: string): Promise<void> {
    await this.options.writeSetting('helper', helper === SAME_MODEL ? undefined : helper);
    this.tell();
  }

  async setRounds(rounds: 'continue' | 'new'): Promise<void> {
    await this.options.writeSetting('rounds', rounds);
    this.tell();
  }

  /** Where Send to Agent goes from now on; requests still waiting here go to the Terminal too. */
  async setSendTo(sendTo: 'chat' | 'terminal'): Promise<void> {
    await this.options.writeSetting('sendTo', sendTo);
    const requests = this.waiting.flatMap((entry) => entry.request ?? []);
    if (sendTo === 'terminal' && requests.length > 0) {
      this.waiting = this.waiting.filter((entry) => !entry.request);
      this.keepWaiting();
      for (const request of requests) await this.options.sendToTerminal(this.root, request);
    }
    this.tell();
  }

  async showItem(id: string): Promise<boolean> {
    return this.options.showItem(this.root, id);
  }

  // -------------------------------------------------------------------------------------------
  // Instructions and memory.

  private added(): string {
    const memory = this.memory();
    let notes: PaperNote[] = [];
    try {
      notes = readPaperNotes(this.root);
    } catch {
      // the Memory page says what is wrong with it
    }
    return addedInstructions({ ...memory.instructions, notes });
  }

  memory(): AgentMemoryDto {
    const instructions = { paper: '', everywhere: readText(this.options.instructionsFile) };
    try {
      instructions.paper = readPaperInstructions(this.root);
      return { notes: readPaperNotes(this.root).map(noteDto), instructions };
    } catch (error) {
      return { notes: [], instructions, problem: errorMessage(error) };
    }
  }

  async saveNote(text: string): Promise<void> {
    await this.needSetUp();
    savePaperNote(this.root, {
      text,
      savedBy: { kind: 'human', name: this.options.personName() },
    });
    this.options.tellMemory();
  }

  updateNote(id: string, text: string): void {
    updatePaperNote(this.root, id, text);
    this.options.tellMemory();
  }

  removeNote(id: string): void {
    removePaperNote(this.root, id);
    this.options.tellMemory();
  }

  /** Of the papers opened before, those with notes of their own. */
  papersWithNotes(papers: readonly { folder: string; title: string }[]): AgentPaperNotesDto[] {
    const here = this.root;
    const seen = new Set([here]);
    const found: AgentPaperNotesDto[] = [];
    for (const paper of papers) {
      const root = findProjectRoot(paper.folder) ?? paper.folder;
      if (seen.has(root)) continue;
      seen.add(root);
      try {
        const notes = readPaperNotes(root).map(noteDto);
        if (notes.length > 0) found.push({ folder: paper.folder, title: paper.title, notes });
      } catch {
        // a paper whose notes cannot be read has none to offer
      }
    }
    return found;
  }

  async importNotes(
    from: { folder: string; title: string },
    ids: readonly string[],
  ): Promise<{ added: number; alreadyHere: number }> {
    await this.needSetUp();
    const root = findProjectRoot(from.folder) ?? from.folder;
    const { added, alreadyHere } = importPaperNotes(this.root, root, ids, from.title);
    this.options.tellMemory();
    return { added: added.length, alreadyHere };
  }

  async writeInstructions(where: 'paper' | 'everywhere', text: string): Promise<void> {
    if (where === 'paper') {
      await this.needSetUp();
      writePaperInstructions(this.root, text);
    } else {
      fs.mkdirSync(path.dirname(this.options.instructionsFile), { recursive: true });
      fs.writeFileSync(this.options.instructionsFile, text.trim() ? `${text.trim()}\n` : '');
    }
    this.options.tellMemory();
  }

  /** Notes are kept in the paper's palimtex folder, which setting the paper up makes. */
  private async needSetUp(): Promise<void> {
    if (hasProjectConfig(this.root) || (await this.options.setUp(this.root))) return;
    throw new Error('Not saved: notes are kept with the paper’s review, which is not set up yet.');
  }

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.tellTimer);
    this.signingIn?.stop.abort();
    if (this.running) this.running.stopped = true;
    this.closeSession();
  }
}

/** A model its account cannot use any more gives way to that account's own, not another's. */
function chosenModel(
  engine: AgentEngine,
  models: readonly AgentModelDto[],
  chosen: string | undefined,
): string | undefined {
  if (models.some((model) => model.id === chosen)) return chosen;
  const ofAccount = models.filter((model) => chosen?.startsWith(`${model.provider}/`));
  return engine.defaultModel(ofAccount.length > 0 ? ofAccount : models);
}

/** A model that is gone (its account signed out) gives way to the main one. */
function chosenHelper(models: readonly { id: string }[], chosen: string | undefined): string {
  if (chosen === NO_HELPERS) return NO_HELPERS;
  return models.some((model) => model.id === chosen) ? chosen! : SAME_MODEL;
}

function noteDto(note: PaperNote): AgentNoteDto {
  return {
    id: note.id,
    text: note.text,
    savedAt: note.savedAt,
    by: note.savedBy?.kind === 'agent' ? 'agent' : 'you',
    ...(note.from ? { from: note.from } : {}),
  };
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}
