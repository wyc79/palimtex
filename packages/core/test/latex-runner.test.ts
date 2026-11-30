import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runLatexCompile, runLatexCompileSync } from '../src/verify/latex-runner.js';

const tempDirs: string[] = [];

function makeCompilerFixture(): { cwd: string; scriptPath: string; tracePath: string } {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-latex-runner-'));
  tempDirs.push(cwd);
  const scriptPath = path.join(cwd, 'fake-compiler.mjs');
  const tracePath = path.join(cwd, 'trace.txt');
  fs.writeFileSync(
    path.join(cwd, 'main.tex'),
    '\\documentclass{article}\\begin{document}x\\end{document}\n',
  );
  fs.writeFileSync(
    scriptPath,
    [
      "import * as fs from 'node:fs';",
      "import * as path from 'node:path';",
      'const [mode, ...args] = process.argv.slice(2);',
      "fs.appendFileSync(path.join(process.cwd(), 'trace.txt'), `${mode}\\n`);",
      "if (mode === 'primary-fail') process.exit(1);",
      "const texArg = [...args].reverse().find((arg) => arg.endsWith('.tex')) ?? 'main.tex';",
      "const stem = path.basename(texArg, '.tex');",
      "fs.writeFileSync(path.join(process.cwd(), `${stem}.pdf`), '%PDF-1.4\\n%%EOF\\n');",
      "fs.writeFileSync(path.join(process.cwd(), `${stem}.synctex.gz`), 'synctex');",
      "fs.writeFileSync(path.join(process.cwd(), `${stem}.aux`), '\\\\relax\\n');",
    ].join('\n'),
    'utf8',
  );
  return { cwd, scriptPath, tracePath };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('cross-platform LaTeX compiler runner', () => {
  it('falls back from a failed default latexmk command to direct engine passes', () => {
    const fixture = makeCompilerFixture();

    const result = runLatexCompileSync({
      cwd: fixture.cwd,
      targetTex: 'main.tex',
      baseName: 'main',
      engine: 'pdflatex',
      primary: {
        command: process.execPath,
        args: [fixture.scriptPath, 'primary-fail'],
      },
      directEngine: {
        command: process.execPath,
        argsPrefix: [fixture.scriptPath, 'engine'],
      },
      allowEngineFallback: true,
    });

    expect(result.exitCode).toBe(0);
    expect(result.usedFallback).toBe(true);
    expect(fs.existsSync(path.join(fixture.cwd, 'main.pdf'))).toBe(true);
    expect(fs.readFileSync(fixture.tracePath, 'utf8').trim().split(/\r?\n/)).toEqual([
      'primary-fail',
      'engine',
      'engine',
    ]);
  });

  it('does not replace an explicitly configured compiler command', () => {
    const fixture = makeCompilerFixture();

    const result = runLatexCompileSync({
      cwd: fixture.cwd,
      targetTex: 'main.tex',
      baseName: 'main',
      engine: 'pdflatex',
      primary: {
        command: process.execPath,
        args: [fixture.scriptPath, 'primary-fail'],
      },
      directEngine: {
        command: process.execPath,
        argsPrefix: [fixture.scriptPath, 'engine'],
      },
      allowEngineFallback: false,
    });

    expect(result.exitCode).toBe(1);
    expect(result.usedFallback).toBe(false);
    expect(fs.existsSync(path.join(fixture.cwd, 'main.pdf'))).toBe(false);
    expect(fs.readFileSync(fixture.tracePath, 'utf8').trim()).toBe('primary-fail');
  });

  it('uses the same fallback policy for asynchronous extension builds', async () => {
    const fixture = makeCompilerFixture();

    const result = await runLatexCompile({
      cwd: fixture.cwd,
      targetTex: 'main.tex',
      baseName: 'main',
      engine: 'pdflatex',
      primary: {
        command: process.execPath,
        args: [fixture.scriptPath, 'primary-fail'],
      },
      directEngine: {
        command: process.execPath,
        argsPrefix: [fixture.scriptPath, 'engine'],
      },
      allowEngineFallback: true,
    });

    expect(result.exitCode).toBe(0);
    expect(result.usedFallback).toBe(true);
    expect(fs.existsSync(path.join(fixture.cwd, 'main.pdf'))).toBe(true);
  });
});
