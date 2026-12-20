/**
 * What the agent names in what it records for the person, looked up as it records it (KF D113):
 * the review's comments, suggestions, sends and batches, and the project's files. A name of
 * nothing there is refused before anything is recorded, and the model is told which, so that it
 * writes again; the chat, which the person reads as it is written, marks them instead.
 */
import * as path from 'node:path';
import {
  buildTexGraph,
  fromProjectRel,
  listProjectRoots,
  readCurrentState,
  toPosix,
} from '@palimtex/core';
import { readFileSync } from 'node:fs';
import { idsAmong, listed, REVIEW_IDS } from '../shared/agent.js';
import { ModelSlip } from './tool-parts.js';

const IDS: { shape: RegExp; none: string }[] = [
  { shape: idsAmong(REVIEW_IDS.suggestion), none: 'no suggestions in the review' },
  { shape: idsAmong(REVIEW_IDS.comment), none: 'no comments in the review' },
  { shape: idsAmong(REVIEW_IDS.request), none: 'no sends' },
  { shape: idsAmong(REVIEW_IDS.batch), none: 'no batches' },
];

/** A file's name as written in a sentence: a folder or two, a name and a known ending. */
const FILE =
  /(?<![\w/~.-])(?:\.\/)?((?:[\w-]+\/)*[\w-]+\.(?:tex|bib|bst|cls|sty|png|jpe?g|gif|pdf|eps|svg|tiff?|py|ipynb|r|jl|sh|mk|csv|tsv|json|ya?ml|txt|md|dat|xlsx?|toml|cfg))(?![\w-]|\.\w)/gi;
const URL = /\bhttps?:\/\/\S+/g;

/** Words the agent wrote, and how far to look in them. */
export interface Said {
  /** Looked through for the review's ids and the project's files. */
  words: string[];
  /** Looked through for the review's ids only: they may name files still to be made. */
  maybeNew: string[];
  /** Files this very call makes or writes in. */
  making: string[];
}

/**
 * Refused when the words name something that is not there. Real are what the review and the
 * project hold, the files suggestions make, and what the paper's text or the people in the
 * review wrote themselves (a sample called C302, a file the person asked for).
 */
export async function checkNames(
  root: string,
  said: Said,
  projectFiles: () => Promise<string[]>,
): Promise<void> {
  const ids = [...said.words, ...said.maybeNew].flatMap(idsIn);
  const files = said.words.flatMap(filesIn);
  if (ids.length === 0 && files.length === 0) return;
  const state = readCurrentState(root);
  const missing = new Map<string, string[]>();
  const add = (none: string, name: string) => {
    const names = missing.get(none) ?? [];
    if (!names.includes(name)) missing.set(none, [...names, name]);
  };
  for (const { id, none } of ids) if (!inReview(state, id)) add(none, id);
  if (files.length > 0) {
    const known = [
      ...(await projectFiles()),
      ...said.making,
      ...[...state.revisions.values()].flatMap((revision) => [
        ...revision.sourceOps.map((op) => op.relPath),
        ...revision.assetOps.map((op) => op.targetRelPath),
      ]),
    ].map((file) => toPosix(file).toLowerCase().replace(/^\.\//, ''));
    for (const file of files) {
      const name = file.toLowerCase();
      const found = known.some(
        (other) =>
          other === name || other.endsWith(`/${name}`) || path.posix.basename(other) === name,
      );
      if (!found) add('no files in the project', file);
    }
  }
  if (missing.size === 0) return;
  // Their own words: what the paper or a person in the review wrote is not made up.
  const written = writtenWords(root, state);
  for (const [none, names] of missing) {
    const left = names.filter((name) => !written.includes(name.toLowerCase()));
    if (left.length > 0) missing.set(none, left);
    else missing.delete(none);
  }
  if (missing.size === 0) return;
  const named = [...missing.values()].flat();
  throw new ModelSlip(
    `Not recorded. You named what is not there: ${[...missing]
      .map(([none, names]) => `${none}: ${names.join(', ')}`)
      .join(
        '; ',
      )}. Name only what a tool gave you or what is in the project, say of anything else what it is in words, and call this again.`,
    `It named ${listed(named)}, which ${named.length === 1 ? 'does' : 'do'} not exist, and was asked to correct that.`,
  );
}

/** The words of a tool's arguments, but those taken as written; `file`s among those it makes. */
export function wordsOf(
  args: Record<string, unknown>,
  asWritten: readonly string[],
  maybeNew: readonly string[],
): Said {
  const said: Said = { words: [], maybeNew: [], making: [] };
  const walk = (value: unknown, key: string): void => {
    if (asWritten.includes(key)) {
      if (key === 'file' && typeof value === 'string') said.making.push(value);
    } else if (typeof value === 'string') {
      (maybeNew.includes(key) ? said.maybeNew : said.words).push(value);
    } else if (Array.isArray(value)) {
      for (const item of value) walk(item, key);
    } else if (value && typeof value === 'object') {
      for (const [inner, item] of Object.entries(value)) walk(item, inner);
    }
  };
  walk(args, '');
  return said;
}

/** The review's ids in what the agent said in the chat that name nothing in the review. */
export function idsNotInReview(root: string, text: string): string[] {
  const ids = idsIn(text);
  if (ids.length === 0) return [];
  const state = readCurrentState(root);
  const missing = [...new Set(ids.map(({ id }) => id))].filter((id) => !inReview(state, id));
  if (missing.length === 0) return [];
  const written = writtenWords(root, state);
  return missing.filter((id) => !written.includes(id.toLowerCase()));
}

type ReviewState = ReturnType<typeof readCurrentState>;

function inReview(state: ReviewState, id: string): boolean {
  if (id.startsWith('REV-')) return state.revisions.has(id);
  if (id.startsWith('SEND-')) return state.agentRequests.has(id);
  if (id.startsWith('BATCH-')) return state.batches.has(id);
  return state.comments.has(id);
}

function idsIn(text: string): { id: string; none: string }[] {
  return IDS.flatMap(({ shape, none }) => [...text.matchAll(shape)].map(([id]) => ({ id, none })));
}

function filesIn(text: string): string[] {
  return [...text.replace(URL, ' ').matchAll(FILE)].map((match) => match[1]!);
}

/** The paper's LaTeX and what people wrote in the review, in small letters. */
function writtenWords(root: string, state: ReviewState): string {
  const parts: string[] = [];
  for (const comment of state.comments.values()) {
    parts.push(comment.body, ...comment.replies.map((reply) => reply.body));
  }
  for (const request of state.agentRequests.values()) if (request.note) parts.push(request.note);
  const files = new Set<string>();
  for (const document of listProjectRoots(root)) {
    try {
      for (const { relPath } of buildTexGraph(root, document.path).files) files.add(relPath);
    } catch {
      // a document that cannot be read has no words to count
    }
  }
  for (const file of files) {
    try {
      parts.push(readFileSync(fromProjectRel(root, file), 'utf8'));
    } catch {
      // gone meanwhile
    }
  }
  return parts.join('\n').toLowerCase();
}
