/**
 * What a paper's things are called on screen: a comment or a suggestion by whoever made it and its
 * number (`Ann · 12`), a PDF, round or request by a word and its number, a checkpoint or batch by
 * its name. The whole number (`C-k7qm-012`) stays with the thing, for agents, the command line and
 * copying; hosts send these words to their pages, and no page makes them itself.
 */
import type { MergedFrom, ProjectedState } from '../events/index.js';
import {
  type IdKind,
  idKindOf,
  idNamePartOf,
  idNumberOf,
  isSentenceWithNumber,
} from '../events/ids.js';
import { authorOf } from './status.js';
import { type Writer, batchWriter } from './writers.js';
import type { Revision } from './types.js';

type State = Pick<
  ProjectedState,
  | 'comments'
  | 'revisions'
  | 'batches'
  | 'rounds'
  | 'checkpoints'
  | 'sessions'
  | 'pdfBuilds'
  | 'agentRequests'
  | 'computers'
  | 'here'
>;

const ANY_NUMBER = /(?<![\w./-])[A-Z]+(?:-[a-z0-9]+)?-?\d+(?![\w/-])/g;

const WORDS: Partial<Record<IdKind, string>> = {
  build: 'PDF',
  round: 'Round',
  request: 'Request',
  batch: 'Batch',
  checkpoint: 'Checkpoint',
  session: 'Session',
};
/** What has a name that somebody gave it, or a word and its number. */
const NAMED: ReadonlySet<IdKind> = new Set(['batch', 'checkpoint', 'session']);
/** Batches nobody named have a name of this kind, with a number. */
const UNNAMED_BATCH = /^(?:BATCH-\S+$|(?:Batch|Edited|Suggesting edit) .*\b(?:BATCH|REV)-)/;

/**
 * A text with every number in it that `shown` has a name for as that says: what an agent wrote,
 * which names things by their numbers. Browser-safe.
 */
export const withShownNames = (text: string, shown: Readonly<Record<string, string>>): string =>
  text.replace(ANY_NUMBER, (id) => shown[id] ?? id);

/** In parentheses after a name: which computer it is of, or that nothing says so. */
const TOLD_APART = / \(([a-z0-9]{4,}|with an earlier version)\)$/;

/** Everything that has a number, as the person reads it. */
export class ShownNames {
  /** Made when first asked for: a long history has many. */
  private names: Map<string, string> | undefined;

  constructor(private readonly state: State) {}

  /** What a thing is called; its number itself where this paper has none like it. */
  of(id: string): string {
    this.names ??= this.work();
    return this.names.get(id) ?? wordAndNumber(id) ?? id;
  }

  /**
   * A sentence of PalimTeX's own, or an agent's, with every number in it as {@link of} has it;
   * what somebody named in quotes. `Batch BATCH-001` is `Batch 1`, not `Batch Batch 1`.
   */
  in(sentence: string): string {
    return sentence
      .replace(ANY_NUMBER, (id) => {
        const kind = idKindOf(id);
        if (!kind || !/\d{3}$/.test(id)) return id;
        const name = this.of(id);
        return NAMED.has(kind) && !name.startsWith(wordAndNumber(id)!) ? `“${name}”` : name;
      })
      .replace(/\b(\w+) (?=\1 \d)/gi, '');
  }

  /** What a suggestion cites of the history: a comment in a round too, `Ann · 3 in Round 1`. */
  cited(id: string): string {
    const [round, comment] = id.split(':');
    return comment ? `${this.of(comment)} in ${this.of(round!)}` : this.of(id);
  }

  /** All of it, by number: for a page that shows these things and cannot ask. */
  all(): Record<string, string> {
    this.names ??= this.work();
    return Object.fromEntries(this.names);
  }

  /**
   * The numbers of what is called so: `Ann · 12`, or as somebody types that, `ann 12`; without
   * what is said after it, everything that differs in that alone.
   */
  called(text: string): string[] {
    const typed = plainly(text);
    if (!typed) return [];
    const all = Object.entries(this.all());
    const exact = all.filter(([, name]) => plainly(name) === typed);
    const found =
      exact.length > 0 ? exact : all.filter(([, name]) => plainly(name, true) === typed);
    return found.map(([id]) => id);
  }

  /** The reason somebody gave as they wrote it, or PalimTeX's own sentence as {@link in} has it. */
  reason(text: string): string {
    return isSentenceWithNumber('reason', text) ? this.in(text) : text;
  }

  /** Why it was suggested: an agent's words with what they name as {@link in} has it. */
  explanation(
    revision: Pick<Revision, 'batchId' | 'explanation' | 'noteBy' | 'writtenBy'>,
  ): string {
    const { explanation, noteBy } = revision;
    const isAgents = !noteBy && this.beganIt(revision)?.kind === 'agent';
    return isAgents ? this.in(explanation) : this.reason(explanation);
  }

  /**
   * What somebody is called: an agent with the person whose computer it was on, where another
   * computer has one of that name, `claude (Ann)`.
   */
  who({ kind, name, fromComputer }: Writer): string {
    if (kind !== 'agent' || !fromComputer) return name;
    const { computers } = this.state;
    if (!computers.some(({ key, agents }) => key !== fromComputer && agents.includes(name)))
      return name;
    return `${name} (${this.personAt(computers.find(({ key }) => key === fromComputer)).join(', ')})`;
  }

  /**
   * Whose computer an entry was written on, where that was not this one: `Ann`, or nobody's name
   * yet. Undefined for one written here, and for one of 0.1, which does not say.
   */
  elsewhere({ fromComputer }: Pick<Writer, 'fromComputer'>): { person?: string } | undefined {
    if (!fromComputer || fromComputer === this.state.here?.key) return undefined;
    const person = this.state.computers.find(({ key }) => key === fromComputer)?.shown;
    return person ? { person } : {};
  }

  /** Whose a computer is, for people: `Ann`, and her code while another one has that name. */
  private personAt(computer: ProjectedState['here']): string[] {
    const { here } = this.state;
    const isHere = computer !== undefined && computer.key === here?.key;
    // Nobody has written there by a name yet.
    const person =
      (isHere ? here.shown : computer?.shown) ?? (isHere ? 'this computer' : 'another computer');
    return apartIn(person).flat();
  }

  private work(): Map<string, string> {
    const names = new Map<string, string>();
    const { comments, revisions, batches, rounds, checkpoints, sessions } = this.state;
    const { pdfBuilds, agentRequests } = this.state;
    const made = [
      ...[...comments.values()].map((comment) => {
        const { commentId, author, externalPdfProvenance: noted } = comment;
        return byPerson(commentId, noted?.externalAuthor ?? this.who(author), comment);
      }),
      ...[...revisions.values()].map((revision) =>
        byPerson(revision.revisionId, this.suggester(revision), revision),
      ),
    ];
    const counted = [
      ...[...pdfBuilds.values()].map((build) => this.counted(build.buildId, build)),
      ...[...rounds.values()].map((round) => this.counted(round.roundId, round)),
      ...[...agentRequests.values()].map((request) => this.counted(request.requestId, request)),
      ...[...batches.values()].filter(isUnnamed).map((batch) => this.counted(batch.batchId, batch)),
    ];
    for (const things of [made, counted]) {
      for (const [id, name] of tellApart(things)) names.set(id, name);
    }
    // An agent may have named it after what it answers: `Answer to C-k7qm-012`.
    const known = Object.fromEntries(names);
    for (const { batchId, name } of batches.values())
      if (!names.has(batchId)) names.set(batchId, withShownNames(name, known));
    for (const { checkpointId, name } of checkpoints.values()) names.set(checkpointId, name);
    for (const { sessionId, name } of sessions.values()) names.set(sessionId, name);
    return names;
  }

  /** `PDF 3`; where another computer has one of that number too, whose it is: `PDF 3 (Ann)`. */
  private counted(id: string, { mergedFrom }: { mergedFrom?: MergedFrom }): Named {
    const code = idNamePartOf(id) ?? '';
    const own = this.state.computers.find(({ codes }) => codes.includes(code));
    return {
      ...{ id, name: wordAndNumber(id)!, apart: [] },
      more: [own ? this.personAt(own) : [], folderOf(mergedFrom), code ? [code] : []],
    };
  }

  /**
   * Whoever suggested it, also where another has changed it since; one an agent made in a session
   * is the agent's.
   */
  suggester(of: Pick<Revision, 'batchId' | 'writtenBy'>): string {
    const writer = this.beganIt(of);
    return writer ? this.who(writer) : '';
  }

  private beganIt({ batchId, writtenBy }: Pick<Revision, 'batchId' | 'writtenBy'>) {
    const batch = this.state.batches.get(batchId);
    if (!batch || writtenBy) return writtenBy?.writers[0];
    const { agentName, author } = batch.provenance;
    return agentName && agentName !== author
      ? { kind: 'agent' as const, name: agentName }
      : agentName
        ? batchWriter(batch)
        : authorOf(batch);
  }
}

const isUnnamed = ({ name }: { name: string }) => !name || UNNAMED_BATCH.test(name);

function wordAndNumber(id: string): string | undefined {
  const kind = idKindOf(id);
  const word = kind && WORDS[kind];
  return word && `${word} ${idNumberOf(id)}`;
}

/** A name as it is typed: without the dot, in any case; `alone`: nor what is in parentheses. */
export const plainly = (name: string, alone = false): string =>
  (alone ? name.replace(/ \([^()]*\)$/, '') : name)
    .toLowerCase()
    .replace(/[\s·]+/g, ' ')
    .trim();

/** A thing and what it is called, with what tells it from another that would read the same. */
interface Named {
  id: string;
  /** `Ann · 12`. */
  name: string;
  /** Said after it in any case: `k7qm`, while two people have the name. */
  apart: readonly string[];
  /** What is added until no other reads the same: one after the other, each in place of the last. */
  more: ReadonlyArray<readonly string[]>;
}

/** `Ann (k7qm)` as the name and what it is told apart by. */
function apartIn(who: string): [name: string, apart: string[]] {
  const [end = '', apart] = TOLD_APART.exec(who) ?? [];
  return [end ? who.slice(0, -end.length) : who, apart ? [apart] : []];
}

const folderOf = (mergedFrom?: MergedFrom): string[] => (mergedFrom ? [mergedFrom.folder] : []);

/**
 * `Ann · 12`. Versions before 0.2 counted comments and suggestions apart, so a person has a third
 * of each: then the suggestion says that it is one.
 */
function byPerson(id: string, who: string, { mergedFrom }: { mergedFrom?: MergedFrom }): Named {
  const [name, apart] = apartIn(who);
  const kind = idKindOf(id) === 'revision' ? ['suggestion'] : [];
  const code = idNamePartOf(id);
  return {
    ...{ id, name: `${name ? `${name} · ` : ''}${idNumberOf(id)}`, apart },
    more: [
      kind,
      [...kind, ...folderOf(mergedFrom)],
      [...kind, ...(code && !apart.includes(code) ? [code] : [])],
    ],
  };
}

/** Names of which no two read the same; at last by the whole number. */
function tellApart(things: readonly Named[]): Map<string, string> {
  const read = ({ id, name, apart, more }: Named, step: number) => {
    const said = [...apart, ...(step === 0 ? [] : (more[step - 1] ?? [id]))];
    return said.length > 0 ? `${name} (${said.join(', ')})` : name;
  };
  const told = new Map<string, string>();
  const steps = Math.max(0, ...things.map(({ more }) => more.length)) + 1;
  let left = things;
  for (let step = 0; left.length > 0; step += 1) {
    const count = new Map<string, number>();
    for (const thing of left) {
      const name = read(thing, step);
      count.set(name, (count.get(name) ?? 0) + 1);
    }
    const taken = new Set(told.values());
    left = left.filter((thing) => {
      const name = read(thing, step);
      if (step < steps && (count.get(name)! > 1 || taken.has(name))) return true;
      told.set(thing.id, name);
      return false;
    });
  }
  return told;
}
