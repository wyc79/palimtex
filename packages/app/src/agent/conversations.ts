/**
 * The chat's conversations, kept in the app's data for the paper's window (never in the paper's
 * folder): one `.jsonl` file each, a first line naming it and then one line per item, the last
 * line for an id winning. Which engine session continues it is kept with it. What has not been
 * sent yet is in `waiting.json`, and what is still being written in `unsent.json`.
 */
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { picturesIn, type CommentPicture } from '@palimtex/core';
import {
  messageLine,
  type AgentConversationDto,
  type AgentItem,
  type AgentPassage,
  type AgentRequestRef,
  type AgentUnsent,
  type AgentWaiting,
} from '../shared/agent.js';

const TITLE_LENGTH = 60;

type Line =
  | { conversation: string; startedAt: string }
  /** The engine session that continues it. */
  | { ref: string }
  | { item: AgentItem };

/** What a request is about, in the words of its first comment, when the paper still has it. */
export type AboutRequest = (request: AgentRequestRef) => string | undefined;

/** A conversation is called by its first message; by what was sent, not its number (KF D101). */
function shortTitle(
  { text, request, passage }: { text: string; request?: AgentRequestRef; passage?: AgentPassage },
  aboutRequest: AboutRequest,
): string {
  const about = request && aboutRequest(request);
  if (request && !about) {
    const number = Number(/\d+$/.exec(request.id)?.[0]);
    return `Request ${number}, ${request.items} item${request.items === 1 ? '' : 's'}`;
  }
  const title = (about ?? messageLine(text, passage)).replace(/\s+/g, ' ').trim();
  return title.length > TITLE_LENGTH ? `${title.slice(0, TITLE_LENGTH - 1)}…` : title;
}

/** Something not sent yet, and the conversation it was written in. */
export type KeptWaiting = AgentWaiting & { conversation?: string };

export class Conversation {
  readonly items: AgentItem[] = [];
  ref: string | undefined;
  private written = false;

  constructor(
    readonly id: string,
    readonly startedAt: string,
    private readonly file: string,
    private readonly aboutRequest: AboutRequest,
  ) {}

  /** For the list; `unsent` is what it starts with once that has gone out. */
  toDto(unsent?: AgentWaiting): AgentConversationDto {
    const first = this.items.find((item) => item.kind === 'person') ?? unsent;
    return {
      id: this.id,
      startedAt: this.startedAt,
      ...(first ? { title: shortTitle(first, this.aboutRequest) } : {}),
    };
  }

  /** Add an item or change the one with its id; kept on disk unless it is still being said. */
  put(item: AgentItem, keep = true): void {
    const at = this.items.findIndex((candidate) => candidate.id === item.id);
    if (at >= 0) this.items[at] = item;
    else this.items.push(item);
    if (keep) this.append({ item });
  }

  setRef(ref: string): void {
    if (this.ref === ref) return;
    this.ref = ref;
    this.append({ ref });
  }

  private append(line: Line): void {
    // A conversation nothing was said in leaves no file.
    const head = this.written
      ? ''
      : `${JSON.stringify({ conversation: this.id, startedAt: this.startedAt } satisfies Line)}\n`;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, `${head}${JSON.stringify(line)}\n`, { mode: 0o600 });
    this.written = true;
  }

  static read(file: string, aboutRequest: AboutRequest): Conversation | undefined {
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return undefined;
    }
    let conversation: Conversation | undefined;
    for (const line of text.split('\n')) {
      let parsed: Line;
      try {
        parsed = JSON.parse(line) as Line;
      } catch {
        continue; // the empty last line, or one cut off when the app was stopped
      }
      if ('conversation' in parsed) {
        conversation = new Conversation(parsed.conversation, parsed.startedAt, file, aboutRequest);
        conversation.written = true;
      } else if (!conversation) {
        return undefined;
      } else if ('ref' in parsed) {
        conversation.ref = parsed.ref;
      } else if ('item' in parsed) {
        conversation.put(parsed.item, false);
      }
    }
    return conversation;
  }
}

/** What of a conversation has pictures: its messages that were sent. */
export const picturesSentIn = ({
  items,
}: Pick<Conversation, 'items'>): { pictures?: CommentPicture[] }[] =>
  items.flatMap((item) =>
    item.kind === 'person' ? [{ pictures: picturesIn(item.pictures) }] : [],
  );

export class ConversationStore {
  private readonly folder: string;
  private readonly waitingFile: string;
  private readonly unsentFile: string;

  constructor(
    dir: string,
    private readonly aboutRequest: AboutRequest,
  ) {
    this.folder = path.join(dir, 'conversations');
    this.waitingFile = path.join(dir, 'waiting.json');
    this.unsentFile = path.join(dir, 'unsent.json');
  }

  /** A new one; `again`, the id of one where nothing was said before the app was closed. */
  start(again?: string): Conversation {
    const startedAt = new Date().toISOString();
    // Names sort by when they started.
    const id = again ?? `${startedAt.replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
    return new Conversation(
      id,
      startedAt,
      path.join(this.folder, `${id}.jsonl`),
      this.aboutRequest,
    );
  }

  /** Every conversation, newest first. */
  list(): AgentConversationDto[] {
    return this.ids()
      .map((id) => this.open(id)?.toDto())
      .filter((dto): dto is AgentConversationDto => dto !== undefined);
  }

  latest(): Conversation | undefined {
    for (const id of this.ids()) {
      const conversation = this.open(id);
      if (conversation) return conversation;
    }
    return undefined;
  }

  /**
   * Those of these pictures' files that no conversation has. Looked for in each as it is written,
   * so that one cut short counts too; throws when one cannot be read.
   */
  notIn(pictures: readonly string[]): string[] {
    let left = [...pictures];
    const isThere = fs.statSync(this.folder, { throwIfNoEntry: false }) !== undefined;
    for (const name of isThere ? fs.readdirSync(this.folder) : []) {
      if (left.length === 0) break;
      const text = fs.readFileSync(path.join(this.folder, name), 'utf8');
      left = left.filter((picture) => !text.includes(path.parse(picture).name));
    }
    return left;
  }

  open(id: string): Conversation | undefined {
    const file = this.file(id);
    return file ? Conversation.read(file, this.aboutRequest) : undefined;
  }

  remove(id: string): void {
    const file = this.file(id);
    if (file) fs.rmSync(file, { force: true });
  }

  /** None for a name no conversation has. */
  private file(id: string): string | undefined {
    return /^[\w-]+$/.test(id) ? path.join(this.folder, `${id}.jsonl`) : undefined;
  }

  private ids(): string[] {
    try {
      return fs
        .readdirSync(this.folder)
        .filter((name) => name.endsWith('.jsonl'))
        .map((name) => name.slice(0, -'.jsonl'.length))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }

  readWaiting(): KeptWaiting[] {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.waitingFile, 'utf8')) as unknown;
      return Array.isArray(parsed) ? (parsed as KeptWaiting[]) : [];
    } catch {
      return [];
    }
  }

  writeWaiting(waiting: readonly KeptWaiting[]): void {
    this.write(this.waitingFile, waiting.length > 0 ? waiting : undefined);
  }

  /** What was in the message box when the window was closed. */
  readUnsent(): AgentUnsent | undefined {
    try {
      const { text, passage, pictures } = JSON.parse(
        fs.readFileSync(this.unsentFile, 'utf8'),
      ) as Partial<AgentUnsent>;
      const kept = picturesIn(pictures);
      return {
        text: typeof text === 'string' ? text : '',
        ...(typeof passage?.words === 'string' && typeof passage.quote === 'string'
          ? { passage }
          : {}),
        ...(kept?.length ? { pictures: kept } : {}),
      };
    } catch {
      return undefined;
    }
  }

  writeUnsent(unsent: AgentUnsent | undefined): void {
    this.write(this.unsentFile, unsent);
  }

  private write(file: string, value: unknown): void {
    if (value === undefined) {
      fs.rmSync(file, { force: true });
      return;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  }
}
