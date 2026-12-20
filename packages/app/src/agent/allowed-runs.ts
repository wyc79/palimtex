/**
 * Runs the person allowed ahead of time (KF D104): one script whatever comes after its name, one
 * exact command, or every run. Kept in the app's data for this paper and this computer, never in
 * the paper's folder: a co-author's yes is not this person's.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isContained, toPosix } from '@palimtex/core';
import type { AgentAllowedRuns, AgentAlways } from '../shared/agent.js';
import { baseName, short } from './tool-parts.js';

/** A command, and what counts as the same one the next time. */
export interface SimilarRun {
  id: string;
  /** Its script's name, or the command. */
  name: string;
  /** One script of the project, run by itself: what comes after its name may differ. */
  script?: true;
}

const RUNS_SCRIPTS = /^(python[\d.]*|rscript|julia|node|sh|bash|zsh|ruby|perl|octave)(\.exe)?$/i;
/** Words, paths and options; nothing a shell reads as more than that. */
const PLAIN = /^[\p{L}\p{N} ._/=:,+@-]+$/u;

/**
 * What "always" would cover: a script of the project with whatever comes after its name, as long
 * as that stays in the project too; anything a shell does more with, only word for word.
 */
export function similarRun(root: string, command: string, folder: string): SimilarRun {
  const exact = { id: `= ${folder}\n${command}`, name: short(command, 80) };
  if (!PLAIN.test(command)) return exact;
  const inProject = (file: string): string | undefined => {
    const place = path.resolve(root, folder, file);
    return isContained(root, place) ? toPosix(path.relative(root, place)) : undefined;
  };
  const [program, ...rest] = command.split(/ +/);
  if (!program || program.includes('=')) return exact;
  const runner = RUNS_SCRIPTS.test(baseName(program));
  if (!runner && !program.includes('/')) return exact;
  const [file, args] = runner ? [rest[0], rest.slice(1)] : [program, rest];
  const script = file && !file.startsWith('-') ? inProject(file) : undefined;
  if (!script || !fs.statSync(path.join(root, script), { throwIfNoEntry: false })?.isFile())
    return exact;
  if (!args.every((arg) => inProject(arg.slice(arg.lastIndexOf('=') + 1)) !== undefined))
    return exact;
  const by = program.includes('/') ? (inProject(program) ?? program) : program;
  return { id: runner ? `${by} ${script}` : script, name: baseName(script), script: true };
}

const NONE: AgentAllowedRuns = { everything: false, runs: [] };

export class AllowedRuns {
  constructor(private readonly file: string) {}

  /** Read each time: another window of the same paper may have changed it. */
  read(): AgentAllowedRuns {
    try {
      const { everything, runs } = JSON.parse(
        fs.readFileSync(this.file, 'utf8'),
      ) as Partial<AgentAllowedRuns>;
      return {
        everything: everything === true,
        runs: Array.isArray(runs)
          ? runs.flatMap(({ id, name }) => (id && name ? [{ id, name }] : []))
          : [],
      };
    } catch {
      return NONE; // none yet, or no longer readable: it asks
    }
  }

  /** Which of these permissions the person gave for this run. */
  covers({ id }: SimilarRun, by: readonly AgentAlways[]): AgentAlways | undefined {
    const { everything, runs } = this.read();
    if (by.includes('similar') && runs.some((run) => run.id === id)) return 'similar';
    return everything && by.includes('everything') ? 'everything' : undefined;
  }

  allow({ id, name }: SimilarRun, always: AgentAlways): void {
    const now = this.read();
    this.write(
      always === 'everything'
        ? { ...now, everything: true }
        : { ...now, runs: [...now.runs.filter((run) => run.id !== id), { id, name }] },
    );
  }

  /** Ask again before this one, or before every run. */
  askAgain(id?: string): void {
    const now = this.read();
    this.write(id ? { ...now, runs: now.runs.filter((run) => run.id !== id) } : NONE);
  }

  private write(allowed: AgentAllowedRuns): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, `${JSON.stringify(allowed, null, 2)}\n`);
  }
}
