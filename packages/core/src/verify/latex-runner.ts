import { spawn, spawnSync } from 'node:child_process';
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

function runCommandAsync(
  cwd: string,
  spec: LatexCommandSpec,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{ exitCode: number; output: string; cancelled?: boolean }> {
  if (signal?.aborted) {
    return Promise.resolve({ exitCode: 1, output: 'Build cancelled.', cancelled: true });
  }
  return new Promise((resolve) => {
    const child = spawn(spec.command, spec.args, { cwd, ...(env ? { env } : {}) });
    let output = '';
    let settled = false;
    const finish = (exitCode: number, cancelled = false) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      resolve({ exitCode, output, ...(cancelled ? { cancelled: true } : {}) });
    };
    const onAbort = () => {
      try {
        child.kill('SIGTERM');
      } catch {
        // The process may have exited between the signal and kill.
      }
      output = `${output}\nBuild cancelled.`;
      finish(1, true);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      output = `${output}${chunk.toString('utf8')}`.slice(-32_000);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      output = `${output}${chunk.toString('utf8')}`.slice(-32_000);
    });
    child.on('error', (error) => {
      output = `${output}\n${error.message}`;
      finish(1);
    });
    child.on('close', (code) => finish(code ?? 1));
  });
}

export async function runLatexCompile(options: LatexCompileOptions): Promise<LatexCompileResult> {
  const primary = await runCommandAsync(options.cwd, options.primary, options.env, options.signal);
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
