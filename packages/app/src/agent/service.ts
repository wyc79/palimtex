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
  addPaperNotes,
  errorMessage,
  findProjectRoot,
  hasProjectConfig,
  importPaperNotes,
  instructionsText,
  isContained,
  isSameNote,
  pictureAddress,
  pictureFileName,
  picturesForAgent,
  picturesIn,
  readCommentThreads,
  readCurrentState,
  readPaperInstructions,
  readPaperNotes,
  removePaperNote,
  savePaperNote,
  shownNamesNow,
  takeBackFromAgent,
  typedWords,
  unansweredComments,
  updatePaperNote,
  wordsWithPictures,
  writePaperInstructions,
  type CommentPicture,
  type PaperNote,
  type PictureShelf,
} from '@palimtex/core';
import {
  INSTRUCTIONS_FOR,
  MESSAGE_PICTURES,
  NO_HELPERS,
  REVIEW_IDS,
  SAME_MODEL,
  idsAmong,
  type AgentAlways,
  type AgentCalls,
  type AgentConversationDto,
  type AgentFoundSkill,
  type AgentInstructionsFor,
  type AgentItem,
  type AgentMemoryDto,
  type AgentMemoryFileDto,
  type AgentMemoryParts,
  type AgentMissing,
  type AgentModelDto,
  type AgentNoteDto,
  type AgentPaperNotesDto,
  type AgentPassage,
  type AgentRequestChat,
  type AgentRequestRef,
  type AgentShown,
  type AgentSignInDto,
  type AgentSkillDto,
  type AgentStateDto,
  type AgentUnsent,
  type AgentWaiting,
} from '../shared/agent.js';
import { paperFolderName } from '../shared/new-paper.js';
import { AllowedRuns } from './allowed-runs.js';
import { Chat, type Queued, type Round } from './chat.js';
import { ConversationStore, picturesSentIn, type Conversation } from './conversations.js';
import type { AgentEngine, AgentTool } from './engine.js';
import { createDelegateTool } from './helpers.js';
import { messagePictures, toldPath } from './message-pictures.js';
import { agentMissing } from './missing.js';
import {
  MAX_MEMORY_FILE_BYTES,
  memoryFileText,
  parseMemoryFile,
  type MemoryFile,
} from './memory-file.js';
import {
  addedInstructions,
  messagePrompt,
  modelsInUse,
  requestPrompt,
  requestText,
} from './prompt.js';
import { idsNotInReview } from './real-names.js';
import type { FoundSkill } from './skill-install.js';
import { skillInFolder, SkillShelf, type SkillShelfOptions } from './skills.js';
import { AGENT_NAME } from './tool-parts.js';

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
  /** `messagePicture`: the file of a picture of a message, when it is there. */
  createTools(
    root: string,
    onNotesChanged: () => void,
    messagePicture: (picture: CommentPicture) => string | undefined,
  ): AgentTool[];
  /** Set a paper up for review, asking the person first; false when they would rather not. */
  setUp(root: string): Promise<boolean>;
  /** Where skills are kept and found: the app's own folder, and the person's home. */
  skills: Pick<SkillShelfOptions, 'folder' | 'settingsFile' | 'home' | 'fetch'>;
  readSettings(): AgentSettings;
  writeSetting<K extends keyof AgentSettings>(key: K, value: AgentSettings[K]): Promise<void>;
  openPage(url: string): void;
  /** Show a comment or suggestion in the paper. */
  showItem(root: string, id: string): Promise<boolean>;
  /** A passage with what is so of its file now (`AgentPassage.unsaved`). */
  passageNow(passage: AgentPassage): Promise<AgentPassage>;
  /** Give a recorded request to an agent in the Terminal tab. */
  sendToTerminal(root: string, request: AgentRequestRef): Promise<void>;
  /** The system's dialogs: where to save a file of this name, and which to open. */
  askWhereToSave(name: string): Promise<string | undefined>;
  askWhichToOpen(): Promise<string | undefined>;
  askWhichFolder(): Promise<string | undefined>;
  /** What to do when the system asks about the sign-ins it keeps. */
  signInStoreHint?: string;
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
  private readonly requestWords = new Map<string, string>();
  /** The conversations used since the window opened, by id. */
  private readonly chats = new Map<string, Chat>();
  /** The one in view. */
  private chat: Chat;
  private engine: Promise<AgentEngine> | undefined;
  private signingIn: SigningIn | undefined;
  /** The file opened last, and the instructions here the person was shown beside it. */
  private opened: { file: MemoryFile; here: AgentMemoryDto['instructions'] } | undefined;
  private readonly shelf: SkillShelf;
  /** The pictures of its messages (./message-pictures.ts). */
  private readonly pictures: PictureShelf;
  /** What is in the message box, as the page last said: kept for its next start (KF D184). */
  private unsent: AgentUnsent | undefined;
  /** Those added here and not sent: only the page knows which the message box still has. */
  private readonly justAdded = new Set<string>();
  private readonly allowedRuns: AllowedRuns;
  /** The skills found behind the link asked about last. */
  private found: FoundSkill[] = [];
  private telling = false;
  private tellAgain = false;
  private disposed = false;
  /** Where Send to Agent went when the settings were last looked at. */
  private sendTo: AgentSettings['sendTo'];

  constructor(private readonly options: AgentServiceOptions) {
    this.sendTo = options.readSettings().sendTo;
    this.store = new ConversationStore(options.dataDir, ({ id }) => this.firstWords(id));
    this.allowedRuns = new AllowedRuns(path.join(options.dataDir, 'allowed-runs.json'));
    this.shelf = new SkillShelf({
      ...options.skills,
      root: this.root,
      onChanged: options.tellMemory,
    });
    this.pictures = messagePictures(options.dataDir);
    this.unsent = this.store.readUnsent();
    const latest = this.store.latest();
    if (latest) this.chatOf(latest);
    const waiting = this.store.readWaiting();
    // One where something waits and nothing was said yet is in no file, and can be the newest.
    const [newest] = [latest?.id, ...waiting.map(({ conversation }) => conversation)]
      .filter((id) => id !== undefined)
      .sort()
      .reverse();
    this.chat = newest ? this.chatAgain(newest) : this.chatOf(this.store.start());
    for (const { conversation, ...entry } of waiting) {
      const chat = conversation ? this.chatAgain(conversation) : this.chat;
      const { text, request, pictures } = entry;
      chat.waiting.push({
        ...entry,
        prompt: (passage) =>
          request
            ? requestPrompt(request)
            : messagePrompt(text, { passage, pictures: this.picturesForAgent(pictures) }),
      });
    }
    this.tidyPictures();
  }

  /** The PalimTeX project: the window's folder, or the one it is in. */
  get root(): string {
    return findProjectRoot(this.options.folder) ?? this.options.folder;
  }

  // -------------------------------------------------------------------------------------------
  // What the page shows.

  /** Why nothing sent now would be answered; asked before a send is recorded (KF D106). */
  async missing(): Promise<AgentMissing | undefined> {
    return (await this.engineState()).missing;
  }

  private async engineState(): Promise<
    Pick<AgentStateDto, 'accounts' | 'signInWays' | 'models' | 'model' | 'problem' | 'missing'>
  > {
    let engine: Pick<AgentStateDto, 'accounts' | 'signInWays' | 'models' | 'model' | 'problem'> = {
      accounts: [],
      signInWays: [],
      models: [],
    };
    try {
      const loaded = await this.loadEngine();
      const models = await loaded.models();
      const accounts = await loaded.accounts();
      const chosen = this.options.readSettings().model;
      // Not another account's model, at that account's cost, because this one does not open.
      const locked = accounts.some((a) => a.locked && chosen?.startsWith(`${a.provider}/`));
      engine = {
        accounts,
        signInWays: [...loaded.signInWays],
        models,
        model: locked ? undefined : chosenModel(loaded, models, chosen),
      };
    } catch (error) {
      this.options.log(
        `agent: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      engine = { ...engine, problem: `The agent could not start: ${errorMessage(error)}` };
    }
    const missing = agentMissing(engine, this.options.signInStoreHint);
    return { ...engine, ...(missing ? { missing } : {}) };
  }

  async state(): Promise<AgentStateDto> {
    const engine = await this.engineState();
    // The conversation as it is now, not as it was before the engine answered.
    const settings = this.options.readSettings();
    return {
      ...engine,
      sendTo: settings.sendTo,
      rounds: settings.rounds,
      helper: chosenHelper(engine.models, settings.helper),
      conversation: this.chat.toDto(),
      items: this.chat.conversation.items,
      shown: this.shownIn(this.chat.conversation.items),
      waiting: this.chat.waiting.map(waitingDto),
      ...(this.unsent ? { unsent: this.unsent } : {}),
      running: this.chat.running,
      allowedRuns: this.allowedRuns.read(),
      others: [...this.chats.values()]
        .filter((chat) => chat !== this.chat && chat.state)
        .map((chat) => chat.toDto()),
      ...(this.chat.status ? { status: this.chat.status } : {}),
      ...(this.signingIn ? { signIn: this.signingIn.dto } : {}),
    };
  }

  /** What the chat names of the review, as the person reads it; the agent has the numbers. */
  private shownIn(items: readonly AgentItem[]): Record<string, string> {
    const named = new Set(JSON.stringify(items).match(idsAmong(...Object.values(REVIEW_IDS))));
    const names = named.size > 0 ? shownNamesNow(this.root) : undefined;
    return names ? Object.fromEntries([...named].map((id) => [id, names.of(id)])) : {};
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

  /** A message typed in the chat, or a question picked there, with the passage it asks about. */
  send(
    text: string,
    shown?: AgentShown,
    passage?: AgentPassage,
    given?: readonly CommentPicture[],
  ): void {
    const pictures = picturesIn(given);
    const message = wordsWithPictures(text.trim(), pictures?.length ?? 0);
    if (!message) return;
    this.chat.declineAsked();
    for (const name of pictureNames([{ pictures }])) this.justAdded.delete(name);
    this.chat.add({
      id: randomUUID(),
      text: message,
      ...(passage ? { passage } : {}),
      ...(pictures ? { pictures } : {}),
      prompt: (now) =>
        messagePrompt(message, {
          shown,
          passage: now,
          pictures: this.picturesForAgent(pictures),
        }),
    });
  }

  keepUnsent(unsent?: AgentUnsent): void {
    this.unsent = unsent ?? undefined;
    try {
      this.store.writeUnsent(this.unsent);
    } catch (error) {
      // Said with every letter typed otherwise; it is still in the message box.
      this.options.log(`The message being written was not kept: ${errorMessage(error)}`);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Pictures that go with a message.

  addPicture(data: string, name?: string): { picture: CommentPicture } | { refused: string } {
    try {
      const picture = this.pictures.put({ data: Buffer.from(data, 'base64'), name });
      this.justAdded.add(pictureFileName(picture));
      return { picture };
    } catch (error) {
      return { refused: errorMessage(error) };
    }
  }

  picture(picture: CommentPicture): string | undefined {
    const data = this.pictures.read(picture);
    return data && pictureAddress(data, picture);
  }

  /** As the CLI gives those of a comment, with the path the agent's tools know them by. */
  private picturesForAgent(pictures: readonly CommentPicture[] | undefined) {
    const pathOf = (picture: CommentPicture) => this.pictures.file(picture) && toldPath(picture);
    return pictures && picturesForAgent(pictures, pathOf, MESSAGE_PICTURES.missing);
  }

  /**
   * Remove those of `names` that no message has any more, sent or waiting, nor the message box.
   * None while a conversation cannot be read: it may have them.
   */
  private forgetPictures(names: readonly string[]): void {
    const waiting = pictureNames([
      ...[...this.chats.values()].flatMap((chat) => chat.waiting),
      ...(this.unsent ? [this.unsent] : []),
    ]);
    const left = names.filter((name) => !this.justAdded.has(name) && !waiting.includes(name));
    if (left.length === 0) return;
    try {
      for (const name of this.store.notIn(left)) {
        fs.rmSync(path.join(this.pictures.dir, name), { force: true });
      }
    } catch (error) {
      this.options.log(`Pictures of messages were not removed: ${errorMessage(error)}`);
    }
  }

  /** As the window starts: what was added and never sent, but for what is younger than a day. */
  private tidyPictures(): void {
    const isOld = (name: string) => {
      const stat = fs.statSync(path.join(this.pictures.dir, name), { throwIfNoEntry: false });
      return stat !== undefined && Date.now() - stat.mtimeMs > 24 * 3600 * 1000;
    };
    this.forgetPictures(this.pictures.names().filter(isOld));
  }

  /** A Send to Agent request, recorded in the paper's history; goes out by itself. */
  sendRequest(request: AgentRequestRef, chat?: AgentRequestChat): void {
    const entry = {
      id: randomUUID(),
      text: requestText(request),
      request,
      ...(chat ? { chat } : {}),
      prompt: () => requestPrompt(request),
    };
    // Which session it is for is settled now, whoever is signed in and whatever waits in the one
    // in view (KF D107): the person finds it where they sent it.
    const fresh = this.chat.conversation.items.length === 0 && this.chat.waiting.length === 0;
    if (fresh || !this.wantsOwn(entry)) this.chat.add(entry);
    else this.addToOwn(this.chat, entry);
  }

  /** What the first comment or reply of a request says; asked for with every list of sessions. */
  private firstWords(requestId: string): string | undefined {
    const known = this.requestWords.get(requestId);
    if (known) return known;
    const { agentRequests, comments } = readCurrentState(this.root);
    const first = agentRequests.get(requestId)?.items[0];
    const comment = first && comments.get(first.commentId);
    const words = first?.replyId
      ? comment?.replies.find(({ replyId }) => replyId === first.replyId)?.body
      : comment && typedWords(comment.body, comment.checkedQuote);
    if (words) this.requestWords.set(requestId, words);
    return words;
  }

  /** A request that is to have a new session stays in the conversation only if it is empty. */
  private takesOver(chat: Chat, entry: Queued): boolean {
    if (chat.conversation.items.length === 0 || !this.wantsOwn(entry)) return false;
    this.addToOwn(chat, entry);
    return true;
  }

  private wantsOwn({ request, chat }: Queued): boolean {
    return request !== undefined && (chat ?? this.options.readSettings().rounds) === 'new';
  }

  private addToOwn(from: Chat, entry: Queued): void {
    const own = this.chatOf(this.store.start());
    if (from === this.chat) this.show(own);
    own.add(entry);
  }

  /** Take back something not sent yet; what came from Review is next to send there again. */
  takeBack(id: string): void {
    for (const chat of this.chats.values()) {
      const taken = chat.waiting.filter((entry) => entry.id === id);
      if (taken.length === 0) continue;
      chat.waiting = chat.waiting.filter((entry) => entry.id !== id);
      this.backToReview(taken);
    }
    this.keepWaiting();
    this.tell();
  }

  /** Requests that will not be sent from here: their comments wait for the next send (KF D106). */
  private backToReview(entries: readonly Queued[]): void {
    for (const { request } of entries) {
      if (!request) continue;
      try {
        const person = { kind: 'human', name: this.options.personName() } as const;
        takeBackFromAgent(this.root, person, { requestId: request.id });
      } catch (error) {
        this.options.log(`agent: ${request.id} was not taken back: ${errorMessage(error)}`);
      }
    }
  }

  /** The person took comments back in Review: how many of each request's items are left. */
  takenBack(requests: readonly AgentRequestRef[]): void {
    const left = new Map(requests.map((request) => [request.id, request]));
    for (const chat of this.chats.values()) {
      chat.waiting = chat.waiting.flatMap((entry) => {
        const request = entry.request && left.get(entry.request.id);
        if (!request) return [entry];
        return request.items > 0 ? [{ ...entry, request, text: requestText(request) }] : [];
      });
      if (chat.request && left.has(chat.request.id)) this.stopIfNothingLeft(chat, chat.request.id);
    }
    this.keepWaiting();
    this.tell();
  }

  /** An agent that hangs would keep the next send waiting behind what was taken back (KF D108). */
  private stopIfNothingLeft(chat: Chat, requestId: string): void {
    const { state, threads } = readCommentThreads(this.root);
    if (unansweredComments(state, threads, requestId).length > 0) return;
    void chat.stop().then(() => chat.sendNext());
  }

  /** Send what waits (after a restart the person says when). */
  sendWaiting(): void {
    this.chat.sendNext();
  }

  async stop(): Promise<void> {
    await this.chat.stop();
  }

  answer(id: string, yes: boolean, always?: AgentAlways): void {
    for (const chat of this.chats.values()) chat.answer(id, yes, always);
  }

  askAgain(id?: string): void {
    this.allowedRuns.askAgain(id);
    this.tell();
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
    const { models, model } = await this.engineState();
    const main = models.find(({ id }) => id === model);
    if (!main) return undefined; // the state's `missing` says why
    const engine = await this.loadEngine();
    return { engine, model: main.id, inUse: modelsInUse(main, this.helperModel(engine, models)) };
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
    this.ownTools ??= [
      ...this.options.createTools(
        this.root,
        () => this.options.tellMemory(),
        (picture) => this.pictures.file(picture),
      ),
      ...this.shelf.tools(),
    ];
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
      allowedRuns: this.allowedRuns,
      takesOver: (from, entry) => this.takesOver(from, entry),
      passageNow: this.options.passageNow,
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
      notInReview: (text) => idsNotInReview(this.root, text),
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

  /** The conversation of this id, begun again if nothing was said in it before the app closed. */
  private chatAgain(id: string): Chat {
    return this.findChat(id) ?? this.chatOf(this.store.start(id));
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
    const unsent = chat.waiting;
    chat.waiting = [];
    this.backToReview(unsent);
    await chat.stop();
    chat.close();
    this.chats.delete(id);
    this.store.remove(id);
    this.keepWaiting();
    this.forgetPictures(pictureNames([...picturesSentIn(chat.conversation), ...unsent]));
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

  /** Where Send to Agent goes from now on; requests still waiting here go to the Terminal too. */
  async setSendTo(sendTo: 'chat' | 'terminal'): Promise<void> {
    await this.options.writeSetting('sendTo', sendTo);
    this.sendTo = sendTo;
    if (sendTo === 'terminal') await this.giveToTerminal();
    this.tell();
  }

  /**
   * The person's settings were changed, on the Settings page for one (KF-D128): the same as here
   * when sends go to the Terminal from now on. A request sent to this agent on purpose while they
   * go there stays when another setting changes.
   */
  async settingsChanged(): Promise<void> {
    if (this.disposed) return;
    const before = this.sendTo;
    this.sendTo = this.options.readSettings().sendTo;
    if (before !== 'terminal' && this.sendTo === 'terminal') await this.giveToTerminal();
    this.tell();
  }

  private async giveToTerminal(): Promise<void> {
    const chats = [...this.chats.values()];
    const requests = chats.flatMap((chat) => chat.waiting.flatMap((entry) => entry.request ?? []));
    if (requests.length === 0) return;
    for (const chat of chats) chat.waiting = chat.waiting.filter((entry) => !entry.request);
    this.keepWaiting();
    for (const request of requests) await this.options.sendToTerminal(this.root, request);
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
    return [this.shelf.instructions(), addedInstructions({ ...memory.instructions, notes })]
      .filter(Boolean)
      .join('\n\n');
  }

  memory(): AgentMemoryDto {
    const instructions = {
      mine: readText(this.ownInstructionsFile),
      paper: '',
      everywhere: readText(this.options.instructionsFile),
    };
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

  /** The person's instructions for this paper alone: with the app's data, never in its folder. */
  private get ownInstructionsFile(): string {
    return path.join(this.options.dataDir, 'instructions.md');
  }

  async writeInstructions(where: AgentInstructionsFor, text: string): Promise<void> {
    if (where === 'paper') await this.needSetUp();
    this.putInstructions(where, text);
    this.options.tellMemory();
  }

  private putInstructions(where: AgentInstructionsFor, text: string): void {
    if (where === 'paper') {
      writePaperInstructions(this.root, text);
      return;
    }
    const file = where === 'mine' ? this.ownInstructionsFile : this.options.instructionsFile;
    const instructions = instructionsText(text);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, instructions ? `${instructions}\n` : '');
  }

  // To and from another computer (KF-D68, ./memory-file.ts).

  async saveMemoryFile(
    title: string,
    parts: AgentMemoryParts,
  ): Promise<{ name: string; inPaper: boolean } | undefined> {
    const { instructions } = this.memory();
    const chosen = parts.instructions.filter((where) => instructions[where]);
    const text = memoryFileText(
      title,
      Object.fromEntries(chosen.map((where) => [where, instructions[where]])),
      parts.notes ? readPaperNotes(this.root) : [],
    );
    const name = paperFolderName(title) || 'paper';
    const place = await this.options.askWhereToSave(`${name}-agent-instructions.json`);
    if (!place) return undefined;
    fs.writeFileSync(place, text);
    return { name: path.basename(place), inPaper: isContained(this.root, place) };
  }

  async openMemoryFile(): Promise<AgentMemoryFileDto | undefined> {
    this.opened = undefined;
    const place = await this.options.askWhichToOpen();
    if (!place) return undefined;
    const file = parseMemoryFile(readMemoryFile(place));
    const { instructions: here, notes } = this.memory();
    this.opened = { file, here };
    return {
      name: path.basename(place),
      title: file.title,
      savedAt: file.savedAt,
      instructions: INSTRUCTIONS_FOR.flatMap((where) => {
        const text = file.instructions[where];
        return text ? [{ where, text, here: here[where] }] : [];
      }),
      notes: file.notes.map(({ text }) => ({
        text,
        alreadyHere: notes.some((note) => isSameNote(note.text, text)),
      })),
    };
  }

  async loadMemoryFile(
    chosen: { instructions: AgentInstructionsFor[]; notes: number[] },
    title?: string,
  ): Promise<void> {
    const { opened } = this;
    if (!opened) throw new Error('That file is no longer open. Choose the file again.');
    const { file } = opened;
    const notes = chosen.notes.flatMap((at) => file.notes[at] ?? []);
    if (notes.length > 0 || chosen.instructions.includes('paper')) await this.needSetUp();
    // Nothing is replaced that the person was not shown.
    const now = this.memory().instructions;
    if (chosen.instructions.some((where) => now[where] !== opened.here[where])) {
      this.opened = undefined;
      throw new Error(
        'Nothing loaded: your instructions changed here meanwhile. Choose the file again.',
      );
    }
    // Notes first: they are refused when there are too many, and then nothing has changed.
    if (notes.length > 0) {
      const you = { kind: 'human', name: this.options.personName() } as const;
      const agent = { kind: 'agent', name: AGENT_NAME } as const;
      // The same paper on another computer is not another paper.
      const other = file.title === title ? undefined : file.title;
      addPaperNotes(
        this.root,
        notes.map(({ text, by, from = other }) => ({
          text,
          savedBy: by === 'agent' ? agent : you,
          ...(from ? { from } : {}),
        })),
      );
    }
    for (const where of chosen.instructions) {
      this.putInstructions(where, file.instructions[where] ?? now[where]);
    }
    this.opened = undefined;
    this.options.tellMemory();
  }

  // -------------------------------------------------------------------------------------------
  // Skills (KF D82, ./skills.ts).

  skills(): AgentSkillDto[] {
    return this.shelf.list();
  }

  useSkill(id: string, on: boolean): void {
    this.shelf.use(id, on);
  }

  async findSkills(link: string): Promise<AgentFoundSkill[]> {
    this.found = [];
    const found = await this.shelf.find(link);
    this.found = found;
    return found.map(({ name, description, files }) => ({
      name,
      description,
      files: files.map((file) => file.path),
      replaces: this.shelf.isInstalled(name),
    }));
  }

  installSkill(name: string): void {
    const skill = this.found.find((candidate) => candidate.name === name);
    if (!skill) throw new Error('That skill is no longer open. Give the link again.');
    this.shelf.install(skill);
  }

  async installSkillFolder(): Promise<string | undefined> {
    const folder = await this.options.askWhichFolder();
    if (!folder) return undefined;
    const skill = skillInFolder(folder);
    this.shelf.install(skill);
    return skill.name;
  }

  removeSkill(id: string): void {
    this.shelf.remove(id);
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

/** What was running or asked when the app was closed did not finish. */
function closeLeftovers(conversation: Conversation): void {
  for (const item of [...conversation.items]) {
    if (item.kind === 'step' && item.state === 'running')
      conversation.put({ ...item, state: 'failed', detail: 'PalimTeX was closed.' }, false);
    if (item.kind === 'ask' && (item.state === 'asking' || item.state === 'running'))
      conversation.put({ ...item, state: 'stopped', result: 'PalimTeX was closed.' }, false);
  }
}

/** The files of the pictures that messages have. */
const pictureNames = (messages: readonly { pictures?: readonly CommentPicture[] }[]): string[] =>
  messages.flatMap(({ pictures = [] }) => pictures.map(pictureFileName));

const waitingDto = ({
  id,
  text,
  passage,
  pictures,
  request,
  chat,
}: AgentWaiting): AgentWaiting => ({
  id,
  text,
  ...(passage ? { passage } : {}),
  ...(pictures ? { pictures } : {}),
  ...(chat ? { chat } : {}),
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

function readMemoryFile(place: string): string {
  let size: number;
  try {
    size = fs.statSync(place).size;
    if (size <= MAX_MEMORY_FILE_BYTES) return fs.readFileSync(place, 'utf8');
  } catch (error) {
    throw new Error(`The file cannot be read: ${errorMessage(error)}`);
  }
  throw new Error('This file is too large to be one of agent instructions.');
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}
