/**
 * What the agent's tools are written with: refusals, arguments and their schemas, the paths a
 * model may name, and the paths it never sees.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PROJECT_SKIP_DIRS, plural, toPosix } from '@palimtex/core';
import type { AgentTool } from './engine.js';

/** A tool's answer is cut here: more would crowd out the conversation. */
const MAX_RESULT_CHARS = 40_000;

/** Who the agent's comments and suggestions say they are from. */
export const AGENT_NAME = 'PalimTeX agent';

/** A refusal the model can act on, and what the person reads when that is not for them. */
export class ToolProblem extends Error {
  constructor(
    message: string,
    readonly shown?: string,
  ) {
    super(message);
  }
}

/** A refusal of what the model got wrong and has to write again (KF D111, D112). */
export class ModelSlip extends ToolProblem {}

/**
 * A tool here, and whether it looks at the paper's review or needs the paper set up for one.
 * What one that records says is looked through for names of nothing (KF D113), but for
 * `asWritten` (words of the paper, a command, a place) and the files `maybeNew` may name.
 */
export type PaperTool = AgentTool & {
  review?: 'read' | 'needed';
  asWritten?: readonly string[];
  maybeNew?: readonly string[];
};

/** A tool whose refusals and errors are its answer, without this computer's paths. */
export function guarded(tool: AgentTool, hidePaths: (text: string) => string): AgentTool {
  return {
    ...tool,
    async run(args, signal, person) {
      try {
        return await tool.run(args, signal, person);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return {
          text: hidePaths(error.message),
          done: tool.doing(args),
          failed: true,
          ...(error instanceof ToolProblem && error.shown ? { shown: error.shown } : {}),
          ...(error instanceof ModelSlip ? { slip: true } : {}),
        };
      }
    },
  };
}

/** Lines of a text with their numbers, from the one asked for, and which these are if not all. */
export function numberedLines(
  file: string,
  content: string,
  fromLine: unknown,
  count: number,
): { text: string; part: string } {
  const lines = content.split(/\r\n|\n|\r/);
  const from = Math.max(1, whole(fromLine) ?? 1);
  if (from > lines.length) throw new ToolProblem(`${file} has ${lines.length} lines.`);
  const shown = lines.slice(from - 1, from - 1 + count);
  const next = from + shown.length;
  const rest = lines.length - (next - 1);
  const numbered = shown.map((line, i) => `${from + i}\t${line}`).join('\n');
  return {
    text:
      rest > 0
        ? `${numbered}\n[${plural(rest, 'more line')}; read on from line ${next}]`
        : numbered,
    part: from > 1 || rest > 0 ? `, lines ${from} to ${next - 1}` : '',
  };
}

/** Hidden files and PalimTeX's own records are not the paper. */
export function isPaperPath(relPath: string): boolean {
  return relPath
    .split('/')
    .every((part) => part !== '' && !part.startsWith('.') && !PROJECT_SKIP_DIRS.has(part));
}

/** A path the model named, as the project writes it; refused when it is not the paper's. */
export function projectFile(root: string, file: string): string {
  const relPath = toPosix(path.relative(root, path.resolve(root, file)));
  if (path.isAbsolute(relPath) || relPath.startsWith('..') || !isPaperPath(relPath)) {
    throw new ToolProblem(`${file} is not a file of the paper.`);
  }
  return relPath;
}

/**
 * Paths on this computer taken out of what the model reads: the paper's folder becomes `.` and
 * the home folder `~` (a cloud folder's path can hold the person's name or address).
 */
export function pathHider(root: string, home = os.homedir()): (text: string) => string {
  const replacements: [string, string][] = [];
  const add = (from: string, to: string) => {
    if (from.length < 2) return;
    replacements.push([from, to]);
    const inJson = JSON.stringify(from).slice(1, -1);
    if (inJson !== from) replacements.push([inJson, to]);
  };
  add(realPath(root), '.');
  add(path.resolve(root), '.');
  add(realPath(home), '~');
  add(home, '~');
  replacements.sort((a, b) => b[0].length - a[0].length);
  return (text) => replacements.reduce((result, [from, to]) => result.split(from).join(to), text);
}

function realPath(file: string): string {
  try {
    return fs.realpathSync(file);
  } catch {
    return file;
  }
}

export const text = (description: string) => ({ type: 'string', description });
export const integer = (description: string) => ({ type: 'integer', minimum: 1, description });

export function object(properties: Record<string, unknown>, required: string[] = []) {
  return { type: 'object', properties, required, additionalProperties: false };
}

export function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => typeof item === 'object' && !!item)
    : [];
}

export function requiredText(args: Record<string, unknown>, name: string): string {
  const value = args[name];
  if (typeof value !== 'string' || !value.trim()) throw new ToolProblem(`${name} is missing.`);
  return value;
}

/** An id of the kind asked for, so nothing else reaches the command line as a word of its own. */
export function idOf(args: Record<string, unknown>, name: string, shape: RegExp): string {
  const value = requiredText(args, name).trim();
  if (!shape.test(value)) throw new ToolProblem(`${name} is not an id like that: ${short(value)}`);
  return value;
}

export function whole(value: unknown): number | undefined {
  const number = Math.floor(Number(value));
  return value !== undefined && value !== null && Number.isFinite(number) ? number : undefined;
}

export function baseName(file: unknown): string {
  return typeof file === 'string' ? (toPosix(file).split('/').at(-1) ?? file) : 'a file';
}

export function short(value: unknown, length = 48): string {
  const line = String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return line.length > length ? `${line.slice(0, length - 1)}…` : line;
}

export function clip(value: string): string {
  return value.length > MAX_RESULT_CHARS
    ? `${value.slice(0, MAX_RESULT_CHARS)}\n[Cut here: ask for less at a time.]`
    : value;
}
