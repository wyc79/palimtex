import * as path from 'node:path';
import type { EventActor, ProjectedState } from '../events/index.js';
import {
  blankCommentsInText,
  buildTexGraph,
  findTexIncludes,
  type TexInclude,
} from '../project/index.js';
import {
  ReviewError,
  isActiveRevision,
  proposeRevisions,
  readCurrentState,
} from '../revisions/index.js';
import type { Revision } from '../revisions/types.js';
import { makeOp } from '../source/ops.js';
import { readPaperText } from '../util/paper-text.js';
import { toPosix } from '../util/paths.js';

/** What ends a document's sections: its references, its appendix, its end. */
const BACK_MATTER_RE =
  /\\(?:appendix|bibliography|bibliographystyle|printbibliography)(?![a-zA-Z])|\\(?:begin\s*\{thebibliography|end\s*\{document)\}/g;

/** The waiting suggestion that has a document read a `.tex` file, whoever made it. */
export function texFileSuggestion(
  state: ProjectedState,
  rootTex: string,
  texFile: string,
): string | undefined {
  const wanted = path.posix.relative(path.posix.dirname(rootTex), texFile);
  return [...state.revisions.values()].find(
    (revision) =>
      isActiveRevision(revision) &&
      revision.sourceOps.some(
        (op) =>
          op.relPath === rootTex &&
          findTexIncludes(op.replacement).some(
            ({ target }) => path.posix.normalize(target) === wanted,
          ),
      ),
  )?.revisionId;
}

/**
 * Suggest that a document reads a `.tex` file nothing reads yet: after the last section it
 * reads, as it reads that one, else after its text. Asked again, the suggestion that waits.
 */
export function connectTexFile(
  projectRoot: string,
  actor: EventActor,
  input: { rootTex: string; texFile: string },
): { revision: Revision; suggestedBefore: boolean } {
  const absRoot = path.resolve(projectRoot);
  const [rootTex, texFile] = [toPosix(input.rootTex), toPosix(input.texFile)];
  if (buildTexGraph(absRoot, rootTex).files.some((file) => file.relPath === texFile)) {
    throw new ReviewError('TEX_FILE_ALREADY_CONNECTED', `${rootTex} reads ${texFile} already.`);
  }
  const state = readCurrentState(absRoot);
  const waiting = state.revisions.get(texFileSuggestion(state, rootTex, texFile) ?? '');
  if (waiting) return { revision: waiting, suggestedBefore: true };

  const text = readPaperText(path.join(absRoot, rootTex));
  const name = path.posix.relative(path.posix.dirname(rootTex), texFile).replace(/\.tex$/i, '');
  const place = placeForSection(text);
  if (!place) {
    throw new ReviewError(
      'NO_DOCUMENT_BODY',
      `${rootTex} has no \\begin{document} to add it after.`,
    );
  }
  const { at, before, command, after } = place;
  const inserted = `${before}\\${command}{${name}}${after}`;
  const { revisions } = proposeRevisions(absRoot, actor, {
    batchName: `Add ${texFile}`,
    origin: actor.kind === 'agent' ? 'agent_structured' : 'manual_suggesting',
    revisions: [
      {
        sourceOps: [makeOp(text, rootTex, at, at, inserted, 'insert')],
        explanation: `Adds ${texFile} to ${rootTex}, so that it is part of the paper.`,
      },
    ],
  });
  return { revision: revisions[0]!, suggestedBefore: false };
}

interface Place {
  at: number;
  before: string;
  command: TexInclude['command'];
  after: string;
}

function placeForSection(text: string): Place | undefined {
  const code = blankCommentsInText(text);
  const body = /\\begin\s*\{document\}/.exec(code);
  if (!body) return undefined;
  const from = body.index + body[0].length;
  const back = [...code.matchAll(BACK_MATTER_RE)].find((match) => match.index >= from);
  const end = back?.index ?? text.length;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';

  // What a table or a list reads is a part of it, not a section.
  const section = findTexIncludes(text)
    .filter(({ from: at, to }) => at >= from && to <= end && isSectionPlace(code.slice(from, at)))
    .at(-1);
  if (section) {
    const line = lineAt(text, section.to);
    return {
      at: line.end,
      before: eol + /^[ \t]*/.exec(text.slice(line.start))![0],
      command: section.command === 'include' ? 'include' : 'input',
      after: '',
    };
  }
  // After the last line of the text: a line before the back matter would be a part of that.
  const written = text.slice(0, end).trimEnd().length;
  const sameLine = !text.slice(written, end).includes('\n');
  return { at: written, before: eol + eol, command: 'input', after: sameLine ? eol : '' };
}

/** Environments whole sections are put in; in any other, a file is a part of a table or a list. */
const SECTION_ENV_RE = /^(?:multicols\*?|spacing|singlespace|onehalfspace|doublespace)$/;

/** Whether the text between `\begin{document}` and a place leaves it open for a section. */
function isSectionPlace(code: string): boolean {
  let depth = 0;
  for (const [, kind, name] of code.matchAll(/\\(begin|end)\s*\{([^}]*)\}/g))
    if (!SECTION_ENV_RE.test(name!.trim())) depth += kind === 'begin' ? 1 : -1;
  return depth === 0;
}

/** The line an offset is on, without its line break. */
function lineAt(text: string, offset: number): { start: number; end: number } {
  const next = text.indexOf('\n', offset);
  const end = next < 0 ? text.length : text[next - 1] === '\r' ? next - 1 : next;
  return { start: text.lastIndexOf('\n', offset - 1) + 1, end: Math.max(end, offset) };
}
