import { findBalanced } from '../latex/commands.js';

/**
 * Macro and environment definitions (`\newcommand`, `\newenvironment`, `\def`, …): their bodies
 * are code, not document structure, so the partitioner reads each as one unit and never looks
 * for paragraphs, headings or environments inside (KF D26: a begin code that opens a minipage
 * and an end code that closes it). Browser-safe.
 */

/** How many brace groups follow the defined name, and how the name is written. */
interface DefinitionShape {
  /** `cs`: `\name` or `{\name}`; `group`: `{name}`; `def`: `\name` then parameter text. */
  name: 'cs' | 'group' | 'def';
  /** Brace groups after the name (optional `[…]` arguments may come before the first). */
  groups: number;
}

const COMMAND = { name: 'cs', groups: 1 } as const;
const ENVIRONMENT = { name: 'group', groups: 2 } as const;
const DEFINITION_SHAPES: Record<string, DefinitionShape> = {
  newcommand: COMMAND,
  renewcommand: COMMAND,
  providecommand: COMMAND,
  DeclareRobustCommand: COMMAND,
  newenvironment: ENVIRONMENT,
  renewenvironment: ENVIRONMENT,
  NewDocumentCommand: { name: 'cs', groups: 2 },
  RenewDocumentCommand: { name: 'cs', groups: 2 },
  ProvideDocumentCommand: { name: 'cs', groups: 2 },
  DeclareDocumentCommand: { name: 'cs', groups: 2 },
  NewDocumentEnvironment: { name: 'group', groups: 3 },
  RenewDocumentEnvironment: { name: 'group', groups: 3 },
  ProvideDocumentEnvironment: { name: 'group', groups: 3 },
  DeclareDocumentEnvironment: { name: 'group', groups: 3 },
  def: { name: 'def', groups: 1 },
  gdef: { name: 'def', groups: 1 },
  edef: { name: 'def', groups: 1 },
  xdef: { name: 'def', groups: 1 },
};

const DEFINITION_START_RE = new RegExp(
  `^[ \\t]*(?:\\\\(?:long|global|protected|outer)(?![A-Za-z@])\\s*)*\\\\(${Object.keys(
    DEFINITION_SHAPES,
  ).join('|')})(?![A-Za-z@])`,
);

/** The definition command a line (comments already removed) starts with, e.g. `newenvironment`. */
export function matchDefinitionStart(line: string): string | null {
  return DEFINITION_START_RE.exec(line)?.[1] ?? null;
}

/** Skips spaces, tabs and line breaks. */
function skipSpace(text: string, pos: number, limit: number): number {
  let i = pos;
  while (i < limit && /\s/.test(text[i]!)) i += 1;
  return i;
}

/** The end of a `\name` control sequence starting at `pos` (letters and `@`, or one other char). */
function controlSequenceEnd(text: string, pos: number, limit: number): number {
  if (text[pos] !== '\\' || pos + 1 >= limit) return -1;
  let i = pos + 1;
  if (!/[A-Za-z@]/.test(text[i]!)) return i + 1;
  while (i < limit && /[A-Za-z@]/.test(text[i]!)) i += 1;
  return i;
}

export interface DefinitionScan {
  /** The definition command, e.g. `newenvironment`. */
  command: string;
  /** Offset just after the definition's last closing brace; -1 when a group never closes. */
  end: number;
}

/**
 * Read the definition starting at `start` (the start of a line) in `text`, where comments are
 * blanked so offsets match the source (`blankCommentsInText`). Brace groups are matched with
 * core's `findBalanced` and may span lines, blank lines and `%` comments. Returns null when no
 * definition starts there or its name cannot be read; `end: -1` when a group is still open at
 * `limit` (a real unbalanced brace).
 */
export function scanDefinition(text: string, start: number, limit: number): DefinitionScan | null {
  const head = DEFINITION_START_RE.exec(text.slice(start, Math.min(limit, start + 400)));
  const command = head?.[1];
  if (!head || !command) return null;
  const shape = DEFINITION_SHAPES[command]!;
  const unclosed = { command, end: -1 };
  const closeOf = (open: number, openCh: string, closeCh: string): number => {
    const close = findBalanced(text, open, openCh, closeCh);
    return close === -1 || close >= limit ? -1 : close;
  };

  let i = skipSpace(text, start + head[0].length, limit);
  if (text[i] === '*' && shape.name !== 'def') i = skipSpace(text, i + 1, limit);

  // The defined name.
  if (shape.name === 'group' || (shape.name === 'cs' && text[i] === '{')) {
    if (text[i] !== '{') return null;
    const close = closeOf(i, '{', '}');
    if (close === -1) return unclosed;
    i = close + 1;
  } else {
    const csEnd = controlSequenceEnd(text, i, limit);
    if (csEnd === -1) {
      // `\def~{…}`: an active character.
      if (shape.name !== 'def' || i >= limit || /[\s{}\\%]/.test(text[i]!)) return null;
      i += 1;
    } else {
      i = csEnd;
    }
  }

  if (shape.name === 'def') {
    // Parameter text (`#1#2`, `(#1,#2)`) runs to the body's opening brace.
    while (i < limit && text[i] !== '{') {
      if (text[i] === '}') return null;
      i += text[i] === '\\' ? 2 : 1;
    }
    if (i >= limit) return unclosed;
  } else {
    i = skipSpace(text, i, limit);
    // Optional arguments: the number of parameters and a default (`[1][Facts]`).
    while (text[i] === '[') {
      const close = closeOf(i, '[', ']');
      if (close === -1) return unclosed;
      i = skipSpace(text, close + 1, limit);
    }
  }

  for (let group = 0; group < shape.groups; group++) {
    if (group > 0) i = skipSpace(text, i, limit);
    if (text[i] !== '{') return i >= limit ? unclosed : null;
    const close = closeOf(i, '{', '}');
    if (close === -1) return unclosed;
    i = close + 1;
  }
  return { command, end: i };
}
