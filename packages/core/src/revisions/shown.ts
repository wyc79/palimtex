/**
 * What a paper's things are called on screen: a comment or a suggestion by whoever made it and its
 * number (`Ann · 12`), a PDF, round or request by a word and its number, a checkpoint or batch by
 * its name. The whole number (`C-k7qm-012`) stays with the thing, for agents, the command line and
 * copying; hosts send these words to their pages, and no page makes them itself.
 */
import type { EventActor, ProjectedState } from '../events/index.js';
import {
  type IdKind,
  idKindOf,
  idNamePartOf,
  idNumberOf,
  isSentenceWithNumber,
} from '../events/ids.js';
import { authorOf } from './status.js';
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
const TOLD_APART = / \((?:[a-z0-9]{4,}|with an earlier version)\)$/;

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

  /** The reason somebody gave as they wrote it, or PalimTeX's own sentence as {@link in} has it. */
  reason(text: string): string {
    return isSentenceWithNumber('reason', text) ? this.in(text) : text;
  }

  /** Why it was suggested: an agent's words with what they name as {@link in} has it. */
  explanation({ batchId, explanation }: Pick<Revision, 'batchId' | 'explanation'>): string {
    const batch = this.state.batches.get(batchId);
    const isAgents = batch && (batch.provenance.agentName || authorOf(batch).kind === 'agent');
    return isAgents ? this.in(explanation) : this.reason(explanation);
  }

  /**
   * What somebody is called: an agent with the person whose computer it was on, where another
   * computer has one of that name, `claude (Ann)`.
   */
  who({ kind, name, fromComputer }: EventActor): string {
    if (kind !== 'agent' || !fromComputer) return name;
    const { computers } = this.state;
    if (!computers.some(({ key, agents }) => key !== fromComputer && agents.includes(name)))
      return name;
    const own = computers.find(({ key }) => key === fromComputer);
    return `${name} (${own?.shown ?? fromComputer})`;
  }

  private work(): Map<string, string> {
    const names = new Map<string, string>();
    const { comments, revisions, batches, rounds, checkpoints, sessions } = this.state;
    const made: Array<[string, string]> = [];
    for (const { commentId, author, externalPdfProvenance } of comments.values()) {
      made.push([commentId, externalPdfProvenance?.externalAuthor ?? this.who(author)]);
    }
    for (const revision of revisions.values()) {
      made.push([revision.revisionId, this.suggester(revision)]);
    }
    tellApart(made.map(([id, who]) => [id, numbered(who, idNumberOf(id))])).forEach((name, id) =>
      names.set(id, name),
    );
    const counted = [
      ...this.state.pdfBuilds.keys(),
      ...rounds.keys(),
      ...this.state.agentRequests.keys(),
      ...[...batches.values()].filter(isUnnamed).map(({ batchId }) => batchId),
    ];
    tellApart(counted.map((id) => [id, wordAndNumber(id)!])).forEach((name, id) =>
      names.set(id, name),
    );
    // An agent may have named it after what it answers: `Answer to C-k7qm-012`.
    const known = Object.fromEntries(names);
    for (const { batchId, name } of batches.values())
      if (!names.has(batchId)) names.set(batchId, withShownNames(name, known));
    for (const { checkpointId, name } of checkpoints.values()) names.set(checkpointId, name);
    for (const { sessionId, name } of sessions.values()) names.set(sessionId, name);
    return names;
  }

  /** Whoever suggested it; one an agent made in a session is the agent's. */
  suggester({ batchId }: Pick<Revision, 'batchId'>): string {
    const batch = this.state.batches.get(batchId);
    if (!batch) return '';
    const { agentName } = batch.provenance;
    return this.who(
      agentName ? { ...authorOf(batch), kind: 'agent', name: agentName } : authorOf(batch),
    );
  }
}

const isUnnamed = ({ name }: { name: string }) => !name || UNNAMED_BATCH.test(name);

function wordAndNumber(id: string): string | undefined {
  const kind = idKindOf(id);
  const word = kind && WORDS[kind];
  return word && `${word} ${idNumberOf(id)}`;
}

/** `Ann · 12`; what tells her from another Ann comes last: `Ann · 12 (k7qm)`. */
function numbered(who: string, number: number): string {
  const [apart = ''] = TOLD_APART.exec(who) ?? [];
  const name = apart ? who.slice(0, -apart.length) : who;
  return `${name ? `${name} · ` : ''}${number}${apart}`;
}

/**
 * Names of which no two read the same. Versions before 0.2 counted comments and suggestions apart,
 * so a person has a third of each: the suggestion says that it is one. What still reads the same
 * has the code or name in its number added, and at last the number itself.
 */
function tellApart(names: ReadonlyArray<readonly [id: string, name: string]>): Map<string, string> {
  const steps: Array<(id: string, name: string) => string> = [
    (id, name) => (idKindOf(id) === 'revision' ? `${name} (suggestion)` : name),
    (id, name) => (idNamePartOf(id) ? `${name} (${idNamePartOf(id)})` : name),
    (id, name) => `${name} (${id})`,
  ];
  let told = names.map(([id, name]) => [id, name] as const);
  for (const step of steps) {
    const count = new Map<string, number>();
    for (const [, name] of told) count.set(name, (count.get(name) ?? 0) + 1);
    told = told.map(([id, name]) => [id, count.get(name)! > 1 ? step(id, name) : name]);
  }
  return new Map(told);
}
