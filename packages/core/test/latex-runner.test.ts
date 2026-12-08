import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isProcessAlive } from '@palimtex/core';
import {
  firstLatexErrors,
  pageCountFromTexOutput,
  runLatexCompile,
  runLatexCompileSync,
} from '../src/verify/latex-runner.js';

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

  it('reports each run latexmk starts, and each fallback pass (D4: progress)', async () => {
    const fixture = makeCompilerFixture();
    const latexmk = path.join(fixture.cwd, 'fake-latexmk.mjs');
    fs.writeFileSync(
      latexmk,
      [
        "process.stdout.write(\"Latexmk: applying rule 'pdflatex'...\\nRun number 1 of rule 'pdflatex'\\n\");",
        // A line split across two writes still counts once.
        "process.stdout.write('Run number 1 of rule ');",
        "setTimeout(() => process.stdout.write(\"'bibtex main'\\nRun number 2 of rule 'pdflatex'\\n\"), 50);",
      ].join('\n'),
    );
    const runs: Array<{ tool: string; pass: number }> = [];
    await runLatexCompile({
      cwd: fixture.cwd,
      targetTex: 'main.tex',
      baseName: 'main',
      engine: 'pdflatex',
      primary: { command: process.execPath, args: [latexmk] },
      allowEngineFallback: false,
      onRun: (run) => runs.push(run),
    });
    expect(runs).toEqual([
      { tool: 'pdflatex', pass: 1 },
      { tool: 'bibtex', pass: 1 },
      { tool: 'pdflatex', pass: 2 },
    ]);

    const fallbackRuns: Array<{ tool: string; pass: number }> = [];
    await runLatexCompile({
      cwd: fixture.cwd,
      targetTex: 'main.tex',
      baseName: 'main',
      engine: 'pdflatex',
      primary: { command: process.execPath, args: [fixture.scriptPath, 'primary-fail'] },
      directEngine: { command: process.execPath, argsPrefix: [fixture.scriptPath, 'engine'] },
      allowEngineFallback: true,
      onRun: (run) => fallbackRuns.push(run),
    });
    expect(fallbackRuns).toEqual([
      { tool: 'pdflatex', pass: 1 },
      { tool: 'pdflatex', pass: 2 },
    ]);
  });

  it('cancelling stops latexmk and every program it started, then settles (D4: Cancel)', async () => {
    const fixture = makeCompilerFixture();
    const pidFile = path.join(fixture.cwd, 'engine.pid');
    // Stands in for latexmk running pdflatex: a child that keeps running until killed.
    const latexmk = path.join(fixture.cwd, 'fake-latexmk.mjs');
    fs.writeFileSync(
      latexmk,
      [
        "import { spawn } from 'node:child_process';",
        "import * as fs from 'node:fs';",
        "const engine = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(engine.pid));`,
        'setInterval(() => {}, 1000);',
      ].join('\n'),
    );
    const controller = new AbortController();
    const running = runLatexCompile({
      cwd: fixture.cwd,
      targetTex: 'main.tex',
      baseName: 'main',
      engine: 'pdflatex',
      primary: { command: process.execPath, args: [latexmk] },
      allowEngineFallback: false,
      signal: controller.signal,
    });
    const deadline = Date.now() + 10000;
    while (!fs.existsSync(pidFile) || fs.readFileSync(pidFile, 'utf8') === '') {
      if (Date.now() > deadline) throw new Error('the fake latexmk did not start its engine');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const enginePid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(isProcessAlive(enginePid)).toBe(true);

    try {
      controller.abort();
      const result = await running;
      expect(result.cancelled).toBe(true);
      // The engine got the signal with latexmk; allow the system a moment to reap it.
      const reaped = Date.now() + 2000;
      while (isProcessAlive(enginePid) && Date.now() < reaped) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(isProcessAlive(enginePid)).toBe(false);
    } finally {
      if (isProcessAlive(enginePid)) process.kill(enginePid, 'SIGKILL');
    }
  });
});

describe('the first LaTeX errors of a compile (Q43)', () => {
  /** One TeX pass's output, as latexmk echoes it (invented text, the shape of a real log). */
  const pass = [
    'This is pdfTeX, Version 3.141592653-2.6-1.40.26 (TeX Live 2024) (preloaded format=pdflatex)',
    '(./main.tex',
    'LaTeX2e <2023-11-01> patch level 1',
    "LaTeX Warning: Reference `fig:x' on page 1 undefined on input line 4.",
    './main.tex:12: Missing $ inserted.',
    '<inserted text> ',
    '                $',
    'l.12 ',
    '     ',
    "I've inserted a begin-math/end-math symbol since I think",
    './main.tex:13: LaTeX Error: \\begin{document} ended by \\end{figure}.',
    '',
    'See the LaTeX manual or LaTeX Companion for explanation.',
    'Type  H <return>  for immediate help.',
    ' ...                                              ',
    '                                                  ',
    'l.13 \\end{figure}',
    '! Undefined control sequence.',
    'l.15 Some \\widgetmacro',
    '                    {}',
    './sections/a.tex:3: Extra }, or forgotten \\endgroup.',
    'l.3 }',
    '(/usr/local/texlive/2024/texmf-dist/tex/latex/base/ts1cmr.fd) [1{/usr/local/texlive/2024/texmf-var/fonts/map/pdftex/updmap/pdftex.map}{/usr/local/texlive/2024/texmf-dist/fonts/enc/dvips/cm-super/cm-super-ts1.enc}] (./main.aux) )',
  ].join('\n');

  it('takes each error line (file:line or "!") with its l.<n> line, once each, the first three', () => {
    // latexmk runs TeX again: the same errors repeat.
    expect(firstLatexErrors(`Latexmk: applying rule 'pdflatex'...\n${pass}\n${pass}`)).toEqual([
      './main.tex:12: Missing $ inserted.\nl.12',
      './main.tex:13: LaTeX Error: \\begin{document} ended by \\end{figure}.\nl.13 \\end{figure}',
      '! Undefined control sequence.\nl.15 Some \\widgetmacro',
    ]);
    expect(firstLatexErrors(pass, 5)).toHaveLength(4);
    expect(firstLatexErrors(pass, 5)[3]).toBe(
      './sections/a.tex:3: Extra }, or forgotten \\endgroup.\nl.3 }',
    );
  });

  it('keeps an error without its l.<n> line, and finds none in a clean or warning-only output', () => {
    expect(
      firstLatexErrors('! Emergency stop.\n*** (job aborted, no legal \\end found)\n'),
    ).toEqual(['! Emergency stop.']);
    expect(
      firstLatexErrors(
        "LaTeX Warning: Citation `x' undefined on input line 3.\nOutput written on main.pdf (1 page).",
      ),
    ).toEqual([]);
  });
});

describe('pageCountFromTexOutput (KF D34)', () => {
  it('reads the last pass of a latexmk run, one page or many, across TeX’s wrapped lines', () => {
    const output = [
      "Latexmk: applying rule 'pdflatex'...",
      'Output written on main.pdf (3 pages, 81234 bytes).',
      "Latexmk: applying rule 'pdflatex'...",
      // TeX wraps its lines at 79 characters, so a long name can split the sentence.
      'Output written on a-rather-long-document-name-for-a-very-long-build-folder/m',
      'ain.pdf (4 pages, 91234 bytes).',
      'Latexmk: All targets (main.pdf) are up-to-date',
    ].join('\n');
    expect(pageCountFromTexOutput(output)).toBe(4);
    expect(pageCountFromTexOutput('Output written on main.pdf (1 page, 1024 bytes).')).toBe(1);
    expect(pageCountFromTexOutput('Output written on\r\n main.pdf (12 pages).')).toBe(12);
  });

  it('is undefined when TeX wrote no output', () => {
    expect(pageCountFromTexOutput('No pages of output.')).toBeUndefined();
    expect(pageCountFromTexOutput('')).toBeUndefined();
  });
});
