/**
 * One conversation at work: what waits to be sent in it, the run under way and its session with
 * the engine. Each runs by itself, so one goes on while the person is in another (KF-D67).
 */
import { randomUUID } from 'node:crypto';
import { errorMessage } from '@palimtex/core';
import type {
  AgentConversationDto,
  AgentItem,
  AgentSessionState,
  AgentWaiting,
} from '../shared/agent.js';
import { shortTitle, type Conversation } from './conversations.js';
import type { AgentEngine, AgentTool, EngineEvent, EngineSession } from './engine.js';
import { BASE_INSTRUCTIONS } from './prompt.js';

/** Streamed words are told to the page at most this often. */
const TELL_EVERY_MS = 40;

export interface Queued extends AgentWaiting {
  prompt: string;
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
  /** Takes a request that is to begin a conversation of its own. */
  takesOver(chat: Chat, entry: Queued): boolean;
  waitingChanged(): void;
  /** Something besides the items changed. */
  changed(): void;
  /** One item was added or changed. */
  said(chat: Chat, item: AgentItem): void;
  /** Nothing runs here any more. */
  ended(chat: Chat): void;
  log(message: string): void;
}

/** The session open with the engine, and what it was opened for. */
interface OpenSession {
  model: string;
  tools: readonly AgentTool[];
  session: EngineSession;
}

export class Chat {
  waiting: Queued[] = [];
  /** What a run is doing besides its steps. */
  status: string | undefined;
  /** How the last run ended, until the person has seen it. */
  outcome: 'finished' | 'failed' | undefined;
  private run: { stopped: boolean } | undefined;
  private runEnded: Promise<void> = Promise.resolve();
  private open: OpenSession | undefined;
  private inUse = '';
  private tellTimer: ReturnType<typeof setTimeout> | undefined;
  private untold: AgentItem | undefined;
  private closed = false;

  constructor(
    readonly conversation: Conversation,
    private readonly deps: ChatDeps,
  ) {}

  get running(): boolean {
    return this.run !== undefined;
  }

  /** What there is to know of it from another session. */
  get state(): AgentSessionState | undefined {
    if (this.running) return 'working';
    return this.waiting.length > 0 ? 'waiting' : this.outcome;
  }

  toDto(): AgentConversationDto {
    const dto = this.conversation.toDto();
    const unsent = this.waiting[0];
    const title = dto.title ?? (unsent && shortTitle(unsent));
    const { state } = this;
    return { ...dto, ...(title ? { title } : {}), ...(state ? { state } : {}) };
  }

  add(entry: Queued): void {
    this.waiting.push(entry);
    this.deps.waitingChanged();
    this.deps.changed();
    this.sendNext();
  }

  sendNext(): void {
    if (this.closed || this.run || this.waiting.length === 0) return;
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

  closeSession(): void {
    this.open?.session.close();
    this.open = undefined;
  }

  /** Nothing is sent or told from here on. */
  close(): void {
    this.closed = true;
    clearTimeout(this.tellTimer);
    if (this.run) this.run.stopped = true;
    this.closeSession();
  }

  private async sendWaiting(run: { stopped: boolean }): Promise<void> {
    try {
      while (this.waiting.length > 0 && !run.stopped) {
        const round = await this.deps.nextRound();
        if (!round || run.stopped) return; // nobody is signed in: it waits
        const next = this.waiting.shift();
        if (!next) return;
        this.deps.waitingChanged();
        if (this.deps.takesOver(this, next)) continue;
        this.conversation.put({
          id: next.id,
          at: new Date().toISOString(),
          kind: 'person',
          text: next.text,
          ...(next.request ? { request: next.request } : {}),
        });
        this.deps.changed();
        await this.runOne(round, next.prompt, run);
      }
    } finally {
      this.run = undefined;
      this.status = undefined;
      this.deps.ended(this);
    }
  }

  private async runOne(round: Round, prompt: string, run: { stopped: boolean }): Promise<void> {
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
          const tool = this.open?.tools.find(({ name }) => name === event.tool);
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
      if (session.ref) this.conversation.setRef(session.ref);
    } catch (error) {
      outcome = { outcome: 'failed' as const, problem: errorMessage(error) };
    }
    endSaying();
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
      tools,
      instructions: () => ({
        base: BASE_INSTRUCTIONS,
        added: [this.inUse, this.deps.added()].filter(Boolean).join('\n\n'),
      }),
    });
    this.open = { model, tools, session };
    return session;
  }

  private put(item: AgentItem): void {
    this.flushUntold();
    this.conversation.put(item);
    this.deps.said(this, item);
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
    if (item) this.deps.said(this, item);
  }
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
