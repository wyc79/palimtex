/**
 * The Agent tab's data as the host and the page exchange it: a conversation's items, who is
 * signed in, what waits to be sent, and the paper's instructions and memory.
 */

import type { CommentPicture } from '@palimtex/core/browser';

export type AgentItem = { id: string; at: string } & (
  | {
      kind: 'person';
      text: string;
      request?: AgentRequestRef;
      passage?: AgentPassage;
      /** Kept with the conversation, on this computer. */
      pictures?: readonly CommentPicture[];
    }
  | {
      kind: 'agent';
      text: string;
      /** The review's ids it names that are in no review: shown as words, with a note (KF D113). */
      notInReview?: string[];
    }
  | {
      kind: 'step';
      tool: string;
      /** What the agent is doing or did, for people. */
      text: string;
      state: 'running' | 'done' | 'failed';
      /** Why it failed. */
      detail?: string;
      /** Shown on its own: it left something for the person, rather than only looking. */
      notable?: boolean;
    }
  | {
      kind: 'notice';
      tone: 'info' | 'error';
      text: string;
      /** What the person can do about it, as a button. */
      action?: 'continue' | 'signIn';
    }
  | ({ kind: 'ask'; state: AgentAskState; output?: string; result?: string } & AgentQuestion)
);

/** Something the agent does only once the person says yes (KF D81, D82), and what came of it. */
export interface AgentQuestion {
  /** To run a command, or to install a skill. */
  what: 'run' | 'skill';
  /** The command exactly as it will be run, or the skill's name. */
  subject: string;
  /** The command's folder in the project (empty for its top), or where the skill comes from. */
  where: string;
  /** What it is for, in the agent's words, or what the skill says it does. */
  why: string;
  /** What saying yes brings with it, each to be opened: changed scripts, the skill's text. */
  parts: { title: string; detail?: string; text: string; diff?: boolean }[];
  /** A skill of this name is installed already and gives way to it. */
  replaces?: boolean;
  /** The script a run is of, when always allowing it covers whatever comes after its name. */
  similar?: string;
  /** Not asked about: the person allowed this run, or every run, before (KF D104). */
  allowed?: AgentAlways;
}

/** What a yes to a run allows from then on: the same again, or every run in this paper. */
export type AgentAlways = 'similar' | 'everything';

/** What the person presses for the second, quoted in the history of what it accepts. */
export const RUN_EVERYTHING = 'Run everything in this paper without asking';

/** Runs that are not asked about, for this paper and on this computer. */
export interface AgentAllowedRuns {
  everything: boolean;
  runs: { id: string; name: string }[];
}

/** `no`: the person would rather not. `stopped`: by them, or with the agent. */
export type AgentAskState = 'asking' | 'running' | 'done' | 'failed' | 'stopped' | 'no';

/** A skill the agent can use: a folder with a `SKILL.md` that says how something is done. */
export interface AgentSkillDto {
  /** Its folder on this computer. */
  id: string;
  name: string;
  description: string;
  /** Installed here, another agent's on this computer, or from this paper's folder. */
  from: 'here' | 'computer' | 'paper';
  /** The folder it was found in, for the person (`~/.claude/skills`), or the link it came from. */
  place: string;
  on: boolean;
}

/** A Send to Agent request (`SEND-001`) and how many comments and replies it sends. */
export interface AgentRequestRef {
  id: string;
  items: number;
}

/** Which session a request goes to: the one it was sent from, or one of its own. */
export type AgentRequestChat = 'current' | 'new';

/** Words of the paper a message asks about (Ask on a selection), and where they are. */
export interface AgentPassage {
  /** As the person saw them, shortened. */
  words: string;
  /** As the file has them, in LaTeX. */
  quote: string;
  /** `quote` is as the PDF page has them: the file was not found to say just that. */
  asOnPage?: boolean;
  /** All of them as they were shown, where a suggestion among them makes that not the file's. */
  shown?: string;
  /** From the paper's folder. */
  file?: string;
  line?: number;
  /** The PDF's, for words selected there. */
  page?: number;
  section?: string;
  /** They selected more than `PASSAGE_LIMIT`: `quote` or `shown` is its beginning. */
  cut?: boolean;
  /** The file has changes that are not saved: the host's to say, once more as the question goes out. */
  unsaved?: boolean;
}

/** What is said of a message's pictures, which stay with it. */
export const MESSAGE_PICTURES = {
  along: 'Pictures stay on this computer, with the conversation.',
  missing: 'This picture is no longer on this computer.',
} as const;

/** As many characters of a passage go to the agent: about four pages. */
export const PASSAGE_LIMIT = 12_000;

/** The questions about a passage that are there to be picked. */
export const PASSAGE_QUESTIONS = [
  'Explain this',
  'Question this',
  'Read this as a reviewer',
] as const;

/** A message in one line: with the words it asks about, which “Explain this” needs to be told apart. */
export const messageLine = (text: string, passage?: AgentPassage): string =>
  passage ? `${text} “${passage.words}”` : text;

/** Something to send once the agent is free, or once somebody has signed in. */
export interface AgentWaiting {
  id: string;
  text: string;
  passage?: AgentPassage;
  /** Kept with the conversation, as those of a message that was sent. */
  pictures?: readonly CommentPicture[];
  /** Chosen for this request (KF D101), whatever `rounds` says. */
  chat?: AgentRequestChat;
  request?: AgentRequestRef;
}

export interface AgentModelDto {
  /** `<provider>/<model>`. */
  id: string;
  name: string;
  provider: string;
  providerName: string;
}

/** A way to sign in the Agent tab offers. */
export interface AgentSignInWay {
  id: string;
  provider: string;
  name: string;
  hint?: string;
  /** An account's page in the browser, or a key pasted here. */
  method: 'account' | 'key';
  /** Where a key is made. */
  keyPage?: string;
  /** Comes with a monthly plan; the others are paid per use. */
  plan?: boolean;
  /** The plans to choose from as the key is added, when the provider cannot tell which it is. */
  plans?: readonly { id: string; name: string }[];
  /** Less usual: shown on asking for more. */
  more?: boolean;
}

export interface AgentAccountDto {
  provider: string;
  name: string;
  method: 'account' | 'key' | 'local';
  /** The plan chosen as its key was added. */
  plan?: string;
  /** Saved, but the system will not open it, so it has no models (KF D106). */
  locked?: boolean;
}

/** What is in the message box and not sent. */
export interface AgentUnsent {
  text: string;
  passage?: AgentPassage;
  pictures?: readonly CommentPicture[];
}

/** Why the agent can take nothing now, and what the person can do about it (KF D106). */
export interface AgentMissing {
  why: 'signedOut' | 'locked' | 'noModel' | 'failed';
  text: string;
  how?: string;
}

/** A sign-in under way in the browser. */
export interface AgentSignInDto {
  way: string;
  name: string;
  url?: string;
  /** The code to type on the provider's page. */
  code?: string;
  /** The page asks for the address the browser ended on, when it cannot come back by itself. */
  wantsAddress: boolean;
}

export interface AgentConversationDto {
  id: string;
  startedAt: string;
  /** Its first message, shortened. */
  title?: string;
  /** Nothing when it is at rest and the person has seen how it ended. */
  state?: AgentSessionState;
}

/** At work, waiting for the person's yes, with something not sent yet, or ended since they looked. */
export type AgentSessionState = 'working' | 'asking' | 'waiting' | 'finished' | 'failed';

/** `AgentStateDto.helper` when it is no model of its own. */
export const SAME_MODEL = 'same';
export const NO_HELPERS = 'off';

export interface AgentStateDto {
  /** Where Send to Agent goes: this chat, or an agent in the Terminal tab. */
  sendTo: 'chat' | 'terminal';
  /** Whether a Send to Agent continues the conversation or starts a new one. */
  rounds: 'continue' | 'new';
  accounts: AgentAccountDto[];
  signInWays: AgentSignInWay[];
  signIn?: AgentSignInDto;
  models: AgentModelDto[];
  model?: string;
  /** The sub-agents' model: the main one, one of `models`, or no sub-agents. */
  helper: string;
  conversation: AgentConversationDto;
  items: AgentItem[];
  /** What the things named in there are called on screen, by number (core's `ShownNames`). */
  shown: Record<string, string>;
  waiting: AgentWaiting[];
  /** What was in the message box when the window was closed (KF D184): for a page that starts. */
  unsent?: AgentUnsent;
  running: boolean;
  allowedRuns: AgentAllowedRuns;
  /** The sessions besides this one that are at work or have something new. */
  others: AgentConversationDto[];
  /** What a run is doing besides its steps (shortening the conversation, trying again). */
  status?: string;
  /** Why the agent could not be started, when it could not. */
  problem?: string;
  /** Why what is sent would wait; undefined when the agent can take it. */
  missing?: AgentMissing;
}

/** What the person has in front of them as they write, so "this section" means something. */
export interface AgentShown {
  file: string;
  view: string;
}

export interface AgentNoteDto {
  id: string;
  text: string;
  savedAt: string;
  by: 'you' | 'agent';
  from?: string;
}

/**
 * Whose instructions: `mine` for this paper and only on this computer, `paper` for this paper and
 * everybody who has its folder, `everywhere` for every paper on this computer.
 */
export type AgentInstructionsFor = 'mine' | 'paper' | 'everywhere';
export const INSTRUCTIONS_FOR: readonly AgentInstructionsFor[] = ['mine', 'paper', 'everywhere'];

export interface AgentMemoryDto {
  notes: AgentNoteDto[];
  instructions: Record<AgentInstructionsFor, string>;
  /** Why the memory could not be read. */
  problem?: string;
}

/** Another paper's notes, to choose from. */
export interface AgentPaperNotesDto {
  folder: string;
  title: string;
  notes: AgentNoteDto[];
}

/** What of a paper's instructions and notes goes into a file for another computer. */
export interface AgentMemoryParts {
  instructions: AgentInstructionsFor[];
  notes: boolean;
}

/** Such a file, opened and not yet loaded: what it holds beside what is here. */
export interface AgentMemoryFileDto {
  name: string;
  /** The paper it was saved from. */
  title: string;
  savedAt: string;
  instructions: { where: AgentInstructionsFor; text: string; here: string }[];
  notes: { text: string; alreadyHere: boolean }[];
}

/** What the Agent tab asks its host; each call answers when it is done. */
export interface AgentCalls {
  state(): Promise<AgentStateDto>;
  send(
    text: string,
    shown?: AgentShown,
    passage?: AgentPassage,
    pictures?: readonly CommentPicture[],
  ): void;
  /** Keep what is in the message box, over a restart too; without it, nothing is in it. */
  keepUnsent(unsent?: AgentUnsent): void;
  /** Keep a picture (base64) for the message being written, or say why it is not taken. */
  addPicture(data: string, name?: string): { picture: CommentPicture } | { refused: string };
  /** A picture of the conversation, as a data URL; undefined when it is not here. */
  picture(picture: CommentPicture): string | undefined;
  /** Not to be sent after all; what came from Review is next to send there again. */
  takeBack(id: string): void;
  sendWaiting(): void;
  stop(): Promise<void>;
  /**
   * Yes or no to what the agent asked (an `ask` item); no to a command at work stops it. With
   * `always`, a yes to a run holds for the next ones too.
   */
  answer(id: string, yes: boolean, always?: AgentAlways): void;
  /** Ask again before this allowed run (`allowedRuns`), or before every run. */
  askAgain(id?: string): void;
  newConversation(): void;
  conversations(): AgentConversationDto[];
  openConversation(id: string): void;
  /** Stops it first if it is at work. What it suggested stays in the review. */
  deleteConversation(id: string): Promise<void>;
  signInWithKey(way: string, key: string, plan?: string): Promise<void>;
  signIn(way: string): Promise<void>;
  giveSignInAddress(address: string): void;
  cancelSignIn(): void;
  signOut(provider: string): Promise<void>;
  setModel(model: string): Promise<void>;
  setHelper(helper: string): Promise<void>;
  setSendTo(sendTo: 'chat' | 'terminal'): Promise<void>;
  /** Show a comment or suggestion in the paper; false when there is none of that id. */
  showItem(id: string): Promise<boolean>;
  memory(): AgentMemoryDto;
  saveNote(text: string): Promise<void>;
  updateNote(id: string, text: string): void;
  removeNote(id: string): void;
  papersWithNotes(papers: { folder: string; title: string }[]): AgentPaperNotesDto[];
  importNotes(
    from: { folder: string; title: string },
    ids: string[],
  ): Promise<{ added: number; alreadyHere: number }>;
  writeInstructions(where: AgentInstructionsFor, text: string): Promise<void>;
  /** Ask where, and save the parts there; undefined when the person cancels. */
  saveMemoryFile(
    title: string,
    parts: AgentMemoryParts,
  ): Promise<{ name: string; inPaper: boolean } | undefined>;
  /** Ask for such a file and read it; nothing is loaded yet. */
  openMemoryFile(): Promise<AgentMemoryFileDto | undefined>;
  /**
   * Load these parts of the file opened last (notes by their place in it), over what is here.
   * `title` is this paper's: notes from another keep that one's name.
   */
  loadMemoryFile(
    chosen: { instructions: AgentInstructionsFor[]; notes: number[] },
    title?: string,
  ): Promise<void>;
  skills(): AgentSkillDto[];
  useSkill(id: string, on: boolean): void;
  /** Download what a link names and say what it is; nothing is installed yet. */
  findSkills(link: string): Promise<AgentFoundSkill[]>;
  /** Install one of those found last. */
  installSkill(name: string): void;
  /** Ask for a skill's folder on this computer and install a copy; undefined when cancelled. */
  installSkillFolder(): Promise<string | undefined>;
  /** Delete one installed here. */
  removeSkill(id: string): void;
}

/** A skill found behind a link, before it is installed. */
export interface AgentFoundSkill {
  name: string;
  description: string;
  files: string[];
  /** One of this name is installed already and would be replaced. */
  replaces: boolean;
}

/** The calls by name: the page can run nothing else of the host's agent. */
export const AGENT_CALLS: readonly (keyof AgentCalls)[] = [
  'state',
  'send',
  'keepUnsent',
  'addPicture',
  'picture',
  'takeBack',
  'sendWaiting',
  'stop',
  'answer',
  'askAgain',
  'newConversation',
  'conversations',
  'openConversation',
  'deleteConversation',
  'signInWithKey',
  'signIn',
  'giveSignInAddress',
  'cancelSignIn',
  'signOut',
  'setModel',
  'setHelper',
  'setSendTo',
  'showItem',
  'memory',
  'saveNote',
  'updateNote',
  'removeNote',
  'papersWithNotes',
  'importNotes',
  'writeInstructions',
  'saveMemoryFile',
  'openMemoryFile',
  'loadMemoryFile',
  'skills',
  'useSkill',
  'findSkills',
  'installSkill',
  'installSkillFolder',
  'removeSkill',
];

/** Names in a sentence: `a`, `a and b`, `a, b and c`. */
export function listed(names: readonly string[]): string {
  return names.length < 2
    ? (names[0] ?? '')
    : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * The review's ids as the agent and the chat read them (core's `nextId`): `C004`, `REV-012`,
 * `SEND-003`, `BATCH-002`, and in a paper whose history is kept per person, with that person's
 * short name in them: `C-ana-004`, `REV-ana-012` (KF D115).
 */
export const REVIEW_IDS = {
  comment: /C(?:\d{3,}|-[a-z0-9]{1,12}-\d{3,})/,
  suggestion: /REV-(?:[a-z0-9]{1,12}-)?\d{3,}/,
  request: /SEND-(?:[a-z0-9]{1,12}-)?\d{3,}/,
  batch: /BATCH-(?:[a-z0-9]{1,12}-)?\d{3,}/,
  round: /R(?:\d{3,}|-[a-z0-9]{1,12}-\d{3,})/,
  pdf: /BLD-(?:[a-z0-9]{1,12}-)?\d{3,}/,
  checkpoint: /CKP-(?:[a-z0-9]{1,12}-)?\d{3,}/,
} as const;

/**
 * The whole of a value is one id of this shape. After another paper was merged into this one it can
 * have a folder before it, as palimtex asks for it: `.:C004` this paper's own, `papers/a:C004`.
 */
export const wholeId = (shape: RegExp): RegExp =>
  new RegExp(`^(?:(?!-)[^\\n]+:)?(?:${shape.source})$`);

/** Ids of these shapes among words, each a word of its own. */
export const idsAmong = (...shapes: RegExp[]): RegExp =>
  new RegExp(`(?<![\\w-])(?:${shapes.map((shape) => shape.source).join('|')})(?![\\w-])`, 'g');
