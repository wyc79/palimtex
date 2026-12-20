/**
 * The Agent tab's side in the host: the conversations with the built-in agent (./chat.ts), one of
 * them in view, kept across rounds and restarts until the person starts a new one (or asks for a
 * new one each round). Within one, Send to Agent's requests and typed messages go out one after
 * another; those sent before anybody signed in wait until somebody has.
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
import { Chat, type Queued, type Round } from './chat.js';
import { ConversationStore, type Conversation } from './conversations.js';
import type { AgentEngine, AgentTool } from './engine.js';
import { createDelegateTool } from './helpers.js';
import {
  addedInstructions,
  messagePrompt,
  modelsInUse,
  requestPrompt,
  requestText,
} from './prompt.js';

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
  /** One item added or changed in the conversation in view, without the rest of the state. */
  tellItem(conversation: string, item: AgentItem): void;
  tellMemory(): void;
  log(message: string): void;
}

/** A sign-in under way in the browser. */
interface SigningIn {
  dto: AgentSignInDto;
  stop: AbortController;
  /** Takes the address the browser ended on, once the sign-in asks for it. */
  give?: (address: string) => void;
}

export class AgentService implements AgentCalls {
  private readonly store: ConversationStore;
  /** The conversations used since the window opened, by id. */
  private readonly chats = new Map<string, Chat>();
  /** The one in view. */
  private chat: Chat;
  private engine: Promise<AgentEngine> | undefined;
  private signingIn: SigningIn | undefined;
  private telling = false;
  private tellAgain = false;
  private disposed = false;

  constructor(private readonly options: AgentServiceOptions) {
    this.store = new ConversationStore(options.dataDir);
    this.chat = this.chatOf(this.store.latest() ?? this.store.start());
    for (const { conversation, ...entry } of this.store.readWaiting()) {
      const chat = (conversation && this.findChat(conversation)) || this.chat;
      chat.waiting.push({
        ...entry,
        prompt: entry.request ? requestPrompt(entry.request) : entry.text,
      });
    }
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
      conversation: this.chat.toDto(),
      items: this.chat.conversation.items,
      waiting: this.chat.waiting.map(waitingDto),
      running: this.chat.running,
      others: [...this.chats.values()]
        .filter((chat) => chat !== this.chat && chat.state)
        .map((chat) => chat.toDto()),
      ...(this.chat.status ? { status: this.chat.status } : {}),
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

  // -------------------------------------------------------------------------------------------
  // Sending.

  /** A message typed in the chat. */
  send(text: string, shown?: AgentShown): void {
    const message = text.trim();
    if (!message) return;
    this.chat.add({ id: randomUUID(), text: message, prompt: messagePrompt(message, shown) });
  }

  /** A Send to Agent request, recorded in the paper's history; goes out by itself. */
  sendRequest(request: AgentRequestRef): void {
    const entry = {
      id: randomUUID(),
      text: requestText(request),
      request,
      prompt: requestPrompt(request),
    };
    // One that gets a session of its own does not wait for the session in view.
    if (!(this.chat.running && this.takesOver(this.chat, entry))) this.chat.add(entry);
  }

  /** With a new session for every request, one goes to the conversation only if it is empty. */
  private takesOver(chat: Chat, entry: Queued): boolean {
    if (!entry.request || this.options.readSettings().rounds !== 'new') return false;
    if (chat.conversation.items.length === 0) return false;
    const own = this.chatOf(this.store.start());
    if (chat === this.chat) this.show(own);
    own.add(entry);
    return true;
  }

  /** Take back something not sent yet (a request stays recorded in the review). */
  takeBack(id: string): void {
    for (const chat of this.chats.values())
      chat.waiting = chat.waiting.filter((entry) => entry.id !== id);
    this.keepWaiting();
    this.tell();
  }

  /** Send what waits (after a restart the person says when). */
  sendWaiting(): void {
    this.chat.sendNext();
  }

  async stop(): Promise<void> {
    await this.chat.stop();
  }

  private keepWaiting(): void {
    this.store.writeWaiting(
      [...this.chats.values()].flatMap((chat) =>
        chat.waiting.map((entry) => ({
          ...waitingDto(entry),
          conversation: chat.conversation.id,
        })),
      ),
    );
  }

  private async nextRound(): Promise<Round | undefined> {
    try {
      const engine = await this.loadEngine();
      const models = await engine.models();
      const id = chosenModel(engine, models, this.options.readSettings().model);
      const main = models.find((model) => model.id === id);
      return (
        main && {
          engine,
          model: main.id,
          inUse: modelsInUse(main, this.helperModel(engine, models)),
        }
      );
    } catch {
      return undefined; // the state says why
    }
  }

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

  // -------------------------------------------------------------------------------------------
  // Conversations.

  private chatOf(conversation: Conversation): Chat {
    closeLeftovers(conversation);
    const chat = new Chat(conversation, {
      nextRound: () => this.nextRound(),
      tools: (engine) => this.tools(engine),
      added: () => this.added(),
      takesOver: (from, entry) => this.takesOver(from, entry),
      waitingChanged: () => this.keepWaiting(),
      changed: () => this.tell(),
      said: (from, item) => {
        if (from === this.chat) this.options.tellItem(from.conversation.id, item);
      },
      ended: (from) => {
        if (from === this.chat)
          from.outcome = undefined; // seen as it happened
        else from.closeSession();
        this.tell();
      },
      log: this.options.log,
    });
    this.chats.set(conversation.id, chat);
    return chat;
  }

  private findChat(id: string): Chat | undefined {
    const open = this.chats.get(id);
    if (open) return open;
    const conversation = this.store.open(id);
    return conversation && this.chatOf(conversation);
  }

  /** Bring a conversation into view; the one before goes on with what it does. */
  private show(chat: Chat): void {
    const before = this.chat;
    this.chat = chat;
    chat.outcome = undefined;
    if (before !== chat && !before.running) before.closeSession();
    this.tell();
  }

  newConversation(): void {
    if (this.chat.conversation.items.length > 0) this.show(this.chatOf(this.store.start()));
  }

  /** Every conversation something was written in, newest first. */
  conversations(): AgentConversationDto[] {
    const here = [...this.chats.values()].map((chat) => chat.toDto());
    const known = new Set(here.map(({ id }) => id));
    return [...here, ...this.store.list().filter(({ id }) => !known.has(id))]
      .filter(({ title }) => title)
      .sort((a, b) => (a.id < b.id ? 1 : -1));
  }

  openConversation(id: string): void {
    const chat = this.findChat(id);
    if (!chat) throw new Error('That conversation is no longer there.');
    this.show(chat);
  }

  async deleteConversation(id: string): Promise<void> {
    const chat = this.findChat(id);
    if (!chat) return;
    if (chat === this.chat) this.show(this.chatOf(this.store.start()));
    chat.waiting = [];
    await chat.stop();
    chat.close();
    this.chats.delete(id);
    this.store.remove(id);
    this.keepWaiting();
    this.tell();
    const { ref } = chat.conversation;
    if (ref) (await this.loadEngine()).forget(ref);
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
    await Promise.all([...this.chats.values()].map((chat) => chat.stop()));
    this.closeSessions();
    await (await this.loadEngine()).signOut(provider);
    this.tell();
  }

  /** Someone signed in: use that account unless the model chosen still works, and send what waits. */
  private async accountsChanged(engine: AgentEngine, provider: string): Promise<void> {
    this.closeSessions();
    const models = await engine.models();
    const chosen = this.options.readSettings().model;
    if (!models.some((model) => model.id === chosen)) {
      const ofAccount = models.filter((model) => model.provider === provider);
      await this.options.writeSetting('model', engine.defaultModel(ofAccount));
    }
    this.tell();
    for (const chat of [...this.chats.values()]) chat.sendNext();
  }

  /** They are opened again with the accounts there are by then. */
  private closeSessions(): void {
    for (const chat of this.chats.values()) if (!chat.running) chat.closeSession();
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
    const chats = [...this.chats.values()];
    const requests = chats.flatMap((chat) => chat.waiting.flatMap((entry) => entry.request ?? []));
    if (sendTo === 'terminal' && requests.length > 0) {
      for (const chat of chats) chat.waiting = chat.waiting.filter((entry) => !entry.request);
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
    this.signingIn?.stop.abort();
    for (const chat of this.chats.values()) chat.close();
  }
}

/** Steps that were running when the app was closed did not finish. */
function closeLeftovers(conversation: Conversation): void {
  for (const item of [...conversation.items]) {
    if (item.kind === 'step' && item.state === 'running')
      conversation.put({ ...item, state: 'failed', detail: 'PalimTeX was closed.' }, false);
  }
}

const waitingDto = ({ id, text, request }: AgentWaiting): AgentWaiting => ({
  id,
  text,
  ...(request ? { request } : {}),
});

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
