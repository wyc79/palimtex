import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';

export type LatexEngineName = 'pdflatex' | 'xelatex' | 'lualatex';

export interface LatexCommandSpec {
  command: string;
  args: string[];
}

export interface DirectLatexCommandSpec {
  command: string;
  argsPrefix?: string[];
}

export interface LatexCompileOptions {
  cwd: string;
  targetTex: string;
  baseName: string;
  engine: LatexEngineName;
  primary: LatexCommandSpec;
  directEngine?: DirectLatexCommandSpec;
  bibtex?: DirectLatexCommandSpec;
  allowEngineFallback: boolean;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /**
   * Async only: each program run as it starts: latexmk's rules (`Run number 2 of rule
   * 'pdflatex'` gives `{ tool: 'pdflatex', pass: 2 }`) or a fallback engine or bibtex pass.
   */
  onRun?: (run: { tool: string; pass: number }) => void;
}

export interface LatexCompileResult {
  exitCode: number;
  output: string;
  usedFallback: boolean;
  cancelled?: boolean;
}

function runCommand(
  cwd: string,
  spec: LatexCommandSpec,
  env?: NodeJS.ProcessEnv,
): { exitCode: number; output: string } {
  const result = spawnSync(spec.command, spec.args, {
    cwd,
    encoding: 'utf8',
    ...(env ? { env } : {}),
  });
  const errorText = result.error ? `\n${result.error.message}` : '';
  return {
    exitCode: result.status ?? 1,
    output: `${result.stdout ?? ''}\n${result.stderr ?? ''}${errorText}`,
  };
}

function directEngineArgs(spec: DirectLatexCommandSpec, targetTex: string): string[] {
  return [
    ...(spec.argsPrefix ?? []),
    '-recorder',
    '-synctex=1',
    '-interaction=nonstopmode',
    '-file-line-error',
    targetTex,
  ];
}

/** A TeX error line: `! …`, or `file:line: …` with `-file-line-error`. */
const TEX_ERROR_LINE = /^(?:! |(?:[A-Za-z]:)?[^\s:][^:]*:\d+: )/;

/**
 * The first LaTeX errors in a compile's output (TeX's terminal output, as latexmk echoes it): each
 * error line with the `l.<n>` line that shows where it stopped, once each (latexmk's later passes
 * repeat them), at most `max`. Empty when the output has none.
 */
export function firstLatexErrors(output: string, max = 3): string[] {
  const lines = output.split(/\r?\n/);
  const errors: string[] = [];
  for (let i = 0; i < lines.length && errors.length < max; i++) {
    if (!TEX_ERROR_LINE.test(lines[i]!)) continue;
    let where: string | undefined;
    for (let j = i + 1; j < Math.min(lines.length, i + 12); j++) {
      if (TEX_ERROR_LINE.test(lines[j]!)) break;
      if (/^l\.\d+/.test(lines[j]!)) {
        where = lines[j]!.trimEnd();
        break;
      }
    }
    const error = where ? `${lines[i]!.trimEnd()}\n${where}` : lines[i]!.trimEnd();
    if (!errors.includes(error)) errors.push(error);
  }
  return errors;
}

/**
 * The pages of the PDF a compile wrote, from TeX's last `Output written on <file> (<n> pages`
 * line (latexmk echoes each pass: the last one is the PDF left behind; a line TeX wrapped is
 * joined first). Undefined when the output has none (KF D34).
 */
export function pageCountFromTexOutput(output: string): number | undefined {
  const at = output.lastIndexOf('Output written on');
  if (at < 0) return undefined;
  const sentence = output.slice(at, at + 400).replace(/\r?\n/g, '');
  const match = /\((\d+) pages?\b/.exec(sentence);
  return match ? Number(match[1]) : undefined;
}

export function runLatexCompileSync(options: LatexCompileOptions): LatexCompileResult {
  const primary = runCommand(options.cwd, options.primary, options.env);
  const pdfPath = path.join(options.cwd, `${options.baseName}.pdf`);
  if (primary.exitCode === 0 && fs.existsSync(pdfPath)) {
    return { ...primary, usedFallback: false };
  }
  if (!options.allowEngineFallback) {
    return { ...primary, usedFallback: false };
  }

  const direct = options.directEngine ?? { command: options.engine };
  const outputs = [primary.output, `\n--- ${options.engine} fallback ---\n`];
  let pass = runCommand(
    options.cwd,
    { command: direct.command, args: directEngineArgs(direct, options.targetTex) },
    options.env,
  );
  outputs.push(pass.output);
  if (pass.exitCode !== 0 && !fs.existsSync(pdfPath)) {
    return { exitCode: pass.exitCode, output: outputs.join(''), usedFallback: true };
  }

  const auxPath = path.join(options.cwd, `${options.baseName}.aux`);
  const needsBibtex =
    fs.existsSync(auxPath) && /\\bibdata\s*\{/.test(fs.readFileSync(auxPath, 'utf8'));
  if (needsBibtex) {
    const bibtex = options.bibtex ?? { command: 'bibtex' };
    const bibResult = runCommand(
      options.cwd,
      {
        command: bibtex.command,
        args: [...(bibtex.argsPrefix ?? []), options.baseName],
      },
      options.env,
    );
    outputs.push('\n--- bibtex fallback ---\n', bibResult.output);
  }

  const remainingPasses = needsBibtex ? 2 : 1;
  for (let i = 0; i < remainingPasses; i += 1) {
    pass = runCommand(
      options.cwd,
      { command: direct.command, args: directEngineArgs(direct, options.targetTex) },
      options.env,
    );
    outputs.push(pass.output);
  }

  return { exitCode: pass.exitCode, output: outputs.join(''), usedFallback: true };
}

/** How long a cancelled build's programs get to exit after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 3000;

/**
 * Stop a program and every program it started (latexmk runs pdflatex, bibtex, …). On POSIX the
 * child leads its own process group; on Windows `taskkill /T` walks the tree.
 */
function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
    } else {
      process.kill(-child.pid, signal);
    }
  } catch {
    // Already gone.
  }
}

const RULE_RUN_RE = /Run number (\d+) of rule '([^']+)'/g;

function runCommandAsync(
  cwd: string,
  spec: LatexCommandSpec,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  onRun?: LatexCompileOptions['onRun'],
): Promise<{ exitCode: number; output: string; cancelled?: boolean }> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: 1, output: 'Build cancelled.', cancelled: true });
  }
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args, {
      cwd,
      ...(env ? { env } : {}),
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let output = '';
    let pendingLine = '';
    let cancelled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const finish = (exitCode: number) => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, output, ...(cancelled ? { cancelled: true } : {}) });
    };
    // Settle only once the programs have exited, so nothing writes into a removed folder.
    const onAbort = () => {
      cancelled = true;
      output = `${output}\nBuild cancelled.`;
      killProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), KILL_GRACE_MS);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const collect = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      output = `${output}${text}`.slice(-32_000);
      if (!onRun) return;
      const lines = `${pendingLine}${text}`.split('\n');
      pendingLine = lines.pop() ?? '';
      for (const match of lines.join('\n').matchAll(RULE_RUN_RE)) {
        onRun({ tool: match[2]!.split(' ')[0]!, pass: Number(match[1]) });
      }
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => {
      output = `${output}\n${error.message}`;
      finish(1);
    });
    child.on('close', (code) => finish(cancelled ? 1 : (code ?? 1)));
  });
}

export async function runLatexCompile(options: LatexCompileOptions): Promise<LatexCompileResult> {
  const primary = await runCommandAsync(
    options.cwd,
    options.primary,
    options.env,
    options.signal,
    options.onRun,
  );
  const pdfPath = path.join(options.cwd, `${options.baseName}.pdf`);
  if (primary.cancelled) return { ...primary, usedFallback: false };
  if (primary.exitCode === 0 && fs.existsSync(pdfPath)) {
    return { ...primary, usedFallback: false };
  }
  if (!options.allowEngineFallback) {
    return { ...primary, usedFallback: false };
  }

  const direct = options.directEngine ?? { command: options.engine };
  const outputs = [primary.output, `\n--- ${options.engine} fallback ---\n`];
  let passes = 1;
  options.onRun?.({ tool: options.engine, pass: passes });
  let pass = await runCommandAsync(
    options.cwd,
    { command: direct.command, args: directEngineArgs(direct, options.targetTex) },
    options.env,
    options.signal,
  );
  outputs.push(pass.output);
  if (pass.cancelled) {
    return { exitCode: 1, output: outputs.join(''), usedFallback: true, cancelled: true };
  }
  if (pass.exitCode !== 0 && !fs.existsSync(pdfPath)) {
    return { exitCode: pass.exitCode, output: outputs.join(''), usedFallback: true };
  }

  const auxPath = path.join(options.cwd, `${options.baseName}.aux`);
  const needsBibtex =
    fs.existsSync(auxPath) && /\\bibdata\s*\{/.test(fs.readFileSync(auxPath, 'utf8'));
  if (needsBibtex) {
    const bibtex = options.bibtex ?? { command: 'bibtex' };
    options.onRun?.({ tool: 'bibtex', pass: 1 });
    const bibResult = await runCommandAsync(
      options.cwd,
      { command: bibtex.command, args: [...(bibtex.argsPrefix ?? []), options.baseName] },
      options.env,
      options.signal,
    );
    outputs.push('\n--- bibtex fallback ---\n', bibResult.output);
    if (bibResult.cancelled) {
      return { exitCode: 1, output: outputs.join(''), usedFallback: true, cancelled: true };
    }
  }

  const remainingPasses = needsBibtex ? 2 : 1;
  for (let i = 0; i < remainingPasses; i += 1) {
    passes += 1;
    options.onRun?.({ tool: options.engine, pass: passes });
    pass = await runCommandAsync(
      options.cwd,
      { command: direct.command, args: directEngineArgs(direct, options.targetTex) },
      options.env,
      options.signal,
    );
    outputs.push(pass.output);
    if (pass.cancelled) {
      return { exitCode: 1, output: outputs.join(''), usedFallback: true, cancelled: true };
    }
  }

  return { exitCode: pass.exitCode, output: outputs.join(''), usedFallback: true };
}
