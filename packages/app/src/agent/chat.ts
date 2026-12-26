/**
 * One conversation at work: what waits to be sent in it, the run under way and its session with
 * the engine. Each runs by itself, so one goes on while the person is in another (KF-D67).
 */
import { randomUUID } from 'node:crypto';
import { errorMessage, type CommentPicture } from '@palimtex/core';
import type {
  AgentAlways,
  AgentConversationDto,
  AgentItem,
  AgentPassage,
  AgentRequestRef,
  AgentSessionState,
  AgentWaiting,
} from '../shared/agent.js';
import type { AllowedRuns } from './allowed-runs.js';
import type { Conversation } from './conversations.js';
import {
  CLOSING,
  type AgentEngine,
  type AgentTool,
  type Agreed,
  type EngineEvent,
  type EngineSession,
  type ToolPerson,
  type ToolResult,
} from './engine.js';
import { BASE_INSTRUCTIONS } from './prompt.js';

/** Streamed words are told to the page at most this often. */
const TELL_EVERY_MS = 40;

export interface Queued extends AgentWaiting {
  /** What the agent is given, with the passage it asks about as it is when it goes out. */
  prompt(passage?: AgentPassage): string;
}

/** What the next message runs on. */
export interface Round {
  engine: AgentEngine;
  model: string;
  /** The models at work, for the agent to know. */
  inUse: string;
}

export interface ChatDeps {
  /** Undefined while nobody is signed in. */
  nextRound(): Promise<Round | undefined>;
  tools(engine: AgentEngine): AgentTool[];
  /** The person's instructions and the paper's memory. */
  added(): string;
  allowedRuns: Pick<AllowedRuns, 'covers' | 'allow'>;
  /** Takes a request that is to begin a conversation of its own. */
  takesOver(chat: Chat, entry: Queued): boolean;
  /** A passage with what is so of its file now, when the question about it goes out. */
  passageNow(passage: AgentPassage): Promise<AgentPassage>;
  /** The pictures of a message that goes out now are the paper's from here on. */
  keepWithPaper(pictures: readonly CommentPicture[]): void;
  waitingChanged(): void;
  /** Something besides the items changed. */
  changed(): void;
  /** One item was added or changed. */
  said(chat: Chat, item: AgentItem): void;
  /** Nothing runs here any more. */
  ended(chat: Chat): void;
  log(message: string): void;
  /** The review's ids in what the agent said that name nothing (KF D113). */
  notInReview(text: string): string[];
}

/** The session open with the engine, and what it was opened for. */
interface OpenSession {
  model: string;
  tools: readonly AgentTool[];
  session: EngineSession;
}

/** Something the person was asked: not answered yet, or agreed to and going on. */
interface Asked {
  going: boolean;
  answer(yes: boolean, always?: AgentAlways): void;
  end: Agreed['end'];
}

export class Chat {
  waiting: Queued[] = [];
  /** What a run is doing besides its steps. */
  status: string | undefined;
  /** How the last run ended, until the person has seen it. */
  outcome: 'finished' | 'failed' | undefined;
  /** The request the agent is at work on, if it is on one. */
  request: AgentRequestRef | undefined;
  private run: { stopped: boolean } | undefined;
  private runEnded: Promise<void> = Promise.resolve();
  private open: OpenSession | undefined;
  private inUse = '';
  private tellTimer: ReturnType<typeof setTimeout> | undefined;
  private untold: AgentItem | undefined;
  private readonly closing = new AbortController();
  private readonly asked = new Map<string, Asked>();

  constructor(
    readonly conversation: Conversation,
    private readonly deps: ChatDeps,
  ) {}

  get running(): boolean {
    return this.run !== undefined;
  }

  /** What there is to know of it from another session. */
  get state(): AgentSessionState | undefined {
    if ([...this.asked.values()].some(({ going }) => !going)) return 'asking';
    if (this.running) return 'working';
    return this.waiting.length > 0 ? 'waiting' : this.outcome;
  }

  toDto(): AgentConversationDto {
    const { state } = this;
    return { ...this.conversation.toDto(this.waiting[0]), ...(state ? { state } : {}) };
  }

  add(entry: Queued): void {
    this.waiting.push(entry);
    this.deps.waitingChanged();
    this.deps.changed();
    this.sendNext();
  }

  sendNext(): void {
    if (this.closing.signal.aborted || this.run || this.waiting.length === 0) return;
    const run = { stopped: false };
    this.run = run;
    this.outcome = undefined;
    this.runEnded = this.sendWaiting(run).catch((error: unknown) => {
      this.deps.log(`agent run: ${error instanceof Error ? (error.stack ?? '') : String(error)}`);
    });
  }

  async stop(): Promise<void> {
    if (!this.run) return;
    this.run.stopped = true;
    await this.open?.session.stop();
    await this.runEnded;
  }

  /** The person's yes or no to what they were asked; no to what goes on stops it. */
  answer(id: string, yes: boolean, always?: AgentAlways): void {
    this.asked.get(id)?.answer(yes, always);
  }

  /** They go on writing instead of answering. */
  declineAsked(): void {
    for (const asked of [...this.asked.values()]) if (!asked.going) asked.answer(false);
  }

  closeSession(): void {
    this.open?.session.close();
    this.open = undefined;
  }

  /** Nothing is sent or told from here on. */
  close(): void {
    this.closing.abort(CLOSING);
    clearTimeout(this.tellTimer);
    if (this.run) this.run.stopped = true;
    this.closeSession();
  }

  private async sendWaiting(run: { stopped: boolean }): Promise<void> {
    try {
      while (this.waiting.length > 0 && !run.stopped) {
        const round = await this.deps.nextRound();
        if (!round || run.stopped) return; // it waits, and the state's `missing` says why
        const [next] = this.waiting;
        if (!next) return;
        // It can have waited long: whether its file is saved is said as it is now.
        const passage = next.passage && (await this.deps.passageNow(next.passage));
        if (run.stopped) return;
        if (this.waiting[0] !== next) continue; // taken back meanwhile
        this.waiting.shift();
        this.deps.waitingChanged();
        if (this.deps.takesOver(this, next)) continue;
        if (next.pictures) this.deps.keepWithPaper(next.pictures);
        this.conversation.put({
          id: next.id,
          at: new Date().toISOString(),
          kind: 'person',
          text: next.text,
          ...(next.request ? { request: next.request } : {}),
          ...(passage ? { passage } : {}),
          ...(next.pictures ? { pictures: next.pictures } : {}),
        });
        this.deps.changed();
        this.request = next.request;
        await this.runOne(round, next.prompt(passage), run);
      }
    } finally {
      this.run = undefined;
      this.request = undefined;
      this.status = undefined;
      this.deps.ended(this);
    }
  }

  private async runOne(round: Round, prompt: string, run: { stopped: boolean }): Promise<void> {
    const steps = new Map<string, AgentItem & { kind: 'step' }>();
    let saying: (AgentItem & { kind: 'agent' }) | undefined;
    const now = () => new Date().toISOString();
    /** What it wrote that names what is not there: not shown, and written again once (KF D114). */
    const held: (AgentItem & { kind: 'agent' })[] = [];
    let lastTry = false;
    // Its words are shown once they are all there and checked.
    const endSaying = () => {
      if (!saying) return;
      const said = { ...saying, text: saying.text.trim() };
      saying = undefined;
      const notInReview = this.deps.notInReview(said.text);
      if (notInReview.length === 0) this.put(said);
      else if (lastTry) this.put({ ...said, notInReview });
      else held.push({ ...said, notInReview });
    };
    const onEvent = (event: EngineEvent) => {
      switch (event.type) {
        case 'text':
          if (!saying && !event.delta.trim()) return;
          saying ??= { id: randomUUID(), at: now(), kind: 'agent', text: '' };
          saying = { ...saying, text: saying.text + event.delta };
          return;
        case 'textEnd':
          endSaying();
          return;
        case 'stepStart': {
          endSaying();
          const tool = this.open?.tools.find(({ name }) => name === event.tool);
          if (tool?.asks) return; // shown as its question
          const step = {
            id: randomUUID(),
            at: now(),
            kind: 'step' as const,
            tool: event.tool,
            text: doing(tool, event),
            state: 'running' as const,
            ...(tool?.notable ? { notable: true } : {}),
          };
          steps.set(event.callId, step);
          this.put(step);
          return;
        }
        case 'stepEnd': {
          const step = steps.get(event.callId);
          if (!step) return;
          steps.delete(event.callId);
          if (event.slip) delete step.notable; // among what it looked at: it goes on by itself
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
          this.deps.changed();
      }
    };

    let outcome;
    try {
      const session = await this.session(round);
      outcome = run.stopped ? { outcome: 'stopped' as const } : await session.run(prompt, onEvent);
      if (outcome.outcome === 'done' && held.length > 0 && !run.stopped) {
        lastTry = true;
        outcome = await session.run(writeAgain(held), onEvent);
        if (outcome.outcome === 'done') held.length = 0;
      }
      if (session.ref) this.conversation.setRef(session.ref);
    } catch (error) {
      outcome = { outcome: 'failed' as const, problem: errorMessage(error) };
    }
    endSaying();
    // Not written again (stopped, or it failed): shown as it was, marked, so that nothing is lost.
    for (const said of held) this.put(said);
    for (const step of steps.values()) this.put({ ...step, state: 'failed', detail: 'Stopped.' });
    this.outcome = outcome.outcome === 'stopped' ? undefined : 'finished';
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
      this.outcome = 'failed';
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

  private async session({ engine, model, inUse }: Round): Promise<EngineSession> {
    this.inUse = inUse;
    const tools = this.deps.tools(engine);
    if (this.open?.model === model && this.open.tools === tools) return this.open.session;
    this.closeSession();
    const session = await engine.open({
      ref: this.conversation.ref,
      model,
      tools: tools.map((tool) =>
        tool.asks ? { ...tool, run: (args, signal) => this.runAsking(tool, args, signal) } : tool,
      ),
      instructions: () => ({
        base: BASE_INSTRUCTIONS,
        added: [this.inUse, this.deps.added()].filter(Boolean).join('\n\n'),
      }),
    });
    this.open = { model, tools, session };
    return session;
  }

  private async runAsking(
    tool: AgentTool,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<ToolResult> {
    let asked = false;
    const result = await tool.run(args, signal, {
      ask: (...question) => {
        asked = true;
        return this.ask(...question);
      },
    });
    for (const { end } of [...this.asked.values()]) end('failed', result.shown ?? result.text);
    if (!asked) {
      this.put({
        id: randomUUID(),
        at: new Date().toISOString(),
        kind: 'step',
        tool: tool.name,
        text: result.done,
        state: result.failed ? 'failed' : 'done',
        ...(result.failed ? { detail: result.shown ?? result.text } : {}),
      });
    }
    return result;
  }

  private ask(...[question, signal, about]: Parameters<ToolPerson['ask']>) {
    const own = new AbortController();
    const stopped = AbortSignal.any([signal, this.closing.signal, own.signal]);
    if (stopped.aborted) return Promise.reject(new Error('Stopped.'));
    const id = randomUUID();
    let item: AgentItem & { kind: 'ask' } = {
      id,
      at: new Date().toISOString(),
      kind: 'ask',
      state: 'asking',
      ...question,
    };
    const allowed = about && this.deps.allowedRuns.covers(about.run, about.by);
    return new Promise<Agreed | undefined>((resolve, reject) => {
      const change = (to: Partial<typeof item>) => {
        item = { ...item, ...to };
        this.put(item);
        this.deps.changed();
      };
      const end: Agreed['end'] = (state, result) => {
        if (!this.asked.delete(id)) return;
        stopped.removeEventListener('abort', stopAsking);
        change({ state, result });
      };
      const stopAsking = () => {
        end('stopped', 'Stopped before you answered.');
        reject(new Error('Stopped.'));
      };
      const start = () => {
        this.asked.set(id, { going: true, end, answer: (goOn) => !goOn && own.abort() });
        change({ state: 'running', ...(allowed ? { allowed } : {}) });
        resolve({
          stopped,
          ...(allowed ? { allowed } : {}),
          output: (output) => {
            if (!this.asked.has(id)) return;
            item = { ...item, output };
            this.putPartial(item);
          },
          end,
        });
      };
      if (allowed) {
        start();
        return;
      }
      stopped.addEventListener('abort', stopAsking, { once: true });
      this.asked.set(id, {
        going: false,
        end,
        answer: (yes, always) => {
          stopped.removeEventListener('abort', stopAsking);
          if (!yes) {
            this.asked.delete(id);
            change({ state: 'no' });
            resolve(undefined);
            return;
          }
          if (about && always) this.deps.allowedRuns.allow(about.run, always);
          start();
        },
      });
      change({});
    });
  }

  private put(item: AgentItem): void {
    this.flushUntold();
    this.conversation.put(item);
    this.deps.said(this, item);
  }

  /** What a command prints as it comes: shown soon, kept once it is done. */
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
    if (item) this.deps.said(this, item);
  }
}

/** What the agent is told when what it wrote names what is not there (KF D114). */
function writeAgain(held: readonly (AgentItem & { kind: 'agent' })[]): string {
  const names = [...new Set(held.flatMap((said) => said.notInReview ?? []))];
  return `What you just wrote for the person was not shown to them: it names what is not in the review (${names.join(', ')}). Write it again for them, in one answer: name only what a tool gave you or what is in the review, and say of anything else what it is in words.`;
}

function doing(
  tool: AgentTool | undefined,
  { tool: name, args }: { tool: string; args: Record<string, unknown> },
): string {
  try {
    return tool?.doing(args) ?? name;
  } catch {
    return name;
  }
}
