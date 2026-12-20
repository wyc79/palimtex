/**
 * The line between PalimTeX's agent and the engine that talks to a model. The service, the tools
 * and the chat know only these types, so an engine can be replaced, and other agents (Claude
 * Code, Codex) can stand behind the same chat.
 */
import type {
  AgentAccountDto,
  AgentAlways,
  AgentModelDto,
  AgentQuestion,
  AgentSignInWay,
} from '../shared/agent.js';
import type { SimilarRun } from './allowed-runs.js';

/** One thing the agent can do. */
export interface AgentTool {
  name: string;
  /** For the model: what it does and when to use it. */
  description: string;
  /** Its arguments as a JSON Schema object. */
  parameters: Record<string, unknown>;
  /** Shown to the person on its own: it leaves them something, rather than only looking. */
  notable?: boolean;
  /** What it is about to do, for the person ("Reading intro.tex"). */
  doing(args: Record<string, unknown>): string;
  /** It asks the person first, and is shown as that question instead of a step. */
  asks?: boolean;
  /** `person` is there for a tool that `asks`. */
  run(args: Record<string, unknown>, signal: AbortSignal, person?: ToolPerson): Promise<ToolResult>;
}

/** The person, for a tool that does nothing without their yes. */
export interface ToolPerson {
  /**
   * Undefined when they would rather not; fails when the agent is stopped meanwhile. A run that
   * one of the permissions in `by` covers goes on without being asked about.
   */
  ask(
    question: AgentQuestion,
    signal: AbortSignal,
    run?: { run: SimilarRun; by: readonly AgentAlways[] },
  ): Promise<Agreed | undefined>;
}

/** Why something is stopped when there is no time left to wait for it. */
export const CLOSING = 'closing';

/** What they said yes to, shown as it goes on. */
export interface Agreed {
  /** They stopped it, or the agent was stopped; its reason is `CLOSING` when the window closes. */
  readonly stopped: AbortSignal;
  /** Not asked about now: which permission they gave before. */
  readonly allowed?: AgentAlways;
  output(text: string): void;
  end(state: 'done' | 'failed' | 'stopped', result: string): void;
}

export interface ToolPicture {
  /** Its bytes, base64. */
  data: string;
  /** `image/png`, `image/jpeg`, `image/gif` or `image/webp`. */
  mimeType: string;
}

export interface ToolResult {
  /** For the model. */
  text: string;
  /** A picture for the model to look at. One that takes none is told so, and the step has failed. */
  picture?: ToolPicture;
  /** What was done, for the person ("Read intro.tex"). */
  done: string;
  /** Refused or failed: `text` says why, for the model to act on. */
  failed?: boolean;
  /** Why, for the person, when `text` also tells the model what to do next. */
  shown?: string;
  /** The model's own mistake, which it is asked to put right: nothing for the person to act on. */
  slip?: true;
}

export type EngineEvent =
  /** More of what the agent is saying. */
  | { type: 'text'; delta: string }
  /** The end of one thing it said. */
  | { type: 'textEnd' }
  | { type: 'stepStart'; callId: string; tool: string; args: Record<string, unknown> }
  | {
      type: 'stepEnd';
      callId: string;
      failed: boolean;
      done?: string;
      text: string;
      slip?: true;
    }
  /** What is happening besides (nothing more when undefined). */
  | { type: 'status'; text?: string };

export interface EngineOutcome {
  outcome: 'done' | 'stopped' | 'failed';
  problem?: string;
  /** The account or key was not accepted. */
  signInAgain?: boolean;
}

export interface EngineSession {
  /** What continues this session later (kept with the conversation). */
  readonly ref: string;
  run(prompt: string, onEvent: (event: EngineEvent) => void): Promise<EngineOutcome>;
  stop(): Promise<void>;
  close(): void;
}

/** What the agent is told, read again before every prompt. */
export interface EngineInstructions {
  /** PalimTeX's own. */
  base: string;
  /** The models at work, the person's instructions and the paper's memory. */
  added: string;
}

/** How an account's sign-in page talks to the person. */
export interface SignInDialogue {
  signal: AbortSignal;
  /** A page to open in the browser, with the code to type there if it needs one. */
  openPage(url: string, code?: string): void;
  /** The address the browser ended on, for when it cannot come back to PalimTeX by itself. */
  askAddress(signal?: AbortSignal): Promise<string>;
}

export interface AgentEngine {
  readonly signInWays: readonly AgentSignInWay[];
  accounts(): Promise<AgentAccountDto[]>;
  /** What the accounts signed in can use, account by account. */
  models(): Promise<AgentModelDto[]>;
  /** The one of `models` to use when none was chosen (or the chosen one is gone): its first account's. */
  defaultModel(models: readonly AgentModelDto[]): string | undefined;
  /** `plan`: one of the way's `plans`. */
  signInWithKey(way: AgentSignInWay, key: string, plan?: string): Promise<void>;
  signIn(way: AgentSignInWay, dialogue: SignInDialogue): Promise<void>;
  signOut(provider: string): Promise<void>;
  /** Start a session, or continue the one `ref` names (a new one when it is gone). */
  open(options: {
    ref?: string;
    model: string;
    tools: readonly AgentTool[];
    instructions: () => EngineInstructions;
    /** False for one that is not continued later (a sub-agent's). */
    keep?: boolean;
  }): Promise<EngineSession>;
  /** Delete what was kept of the session `ref` names. */
  forget(ref: string): void;
}
