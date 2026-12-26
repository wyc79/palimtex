/**
 * What an agent or a person at a terminal is told about a paper that is not UTF-8 (T28), through
 * the built CLI: the code and the sentence, and nothing changed on disk.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type Encoding,
  PASSAGE,
  RESULTS_TEX,
  encodeAs,
  everyFile,
  spliced,
  writePaper,
} from '../../core/test/support/encodings.js';

const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

interface Envelope {
  ok: boolean;
  data: Record<string, unknown>;
  error?: { code: string; message: string; exitCode: number };
}
function runCli(dir: string, ...args: string[]): Envelope & { status: number | null } {
  const res = spawnSync(process.execPath, [CLI_BIN, '--project', dir, ...args], {
    encoding: 'utf8',
  });
  return { ...(JSON.parse(res.stdout) as Envelope), status: res.status };
}

function paper(encoding: Encoding) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-enc-cli-'));
  tempDirs.push(dir);
  const files = writePaper(dir, encoding);
  expect(runCli(dir, 'init').ok).toBe(true);
  return { dir, files };
}

/** A proposal file outside the paper: each edit one suggestion, placed by its text. */
function proposal(edits: Array<[file: string, from: string, to: string]>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-enc-prop-'));
  tempDirs.push(dir);
  const file = path.join(dir, 'proposal.json');
  const revisions = edits.map(([relPath, expectedOriginal, replacement]) => ({
    explanation: 'shorter',
    sourceOps: [{ relPath, expectedOriginal, replacement }],
  }));
  fs.writeFileSync(file, JSON.stringify({ revisions }));
  return file;
}

const SENTENCE =
  'results.tex is not saved as UTF-8, so PalimTeX can show it, build it and keep comments on it, but not change it: that would damage its accented letters. Nothing was changed. To make changes, the paper’s files have to be saved as UTF-8 first, in a text editor that can, such as VS Code; if the paper has a line like \\usepackage[latin1]{inputenc}, write utf8 there instead of latin1. An agent asks the person to do this and does not convert the paper itself.';

describe('the CLI on a paper that is not UTF-8', () => {
  it('refuses a proposal at once, also one quoting an accented word, with the whole sentence', () => {
    const { dir } = paper('latin1');
    const before = everyFile(dir);
    for (const quote of ['is short', 'The résumé']) {
      const file = proposal([['results.tex', quote, 'It']]);
      for (const args of [['propose'], ['propose', '--dry-run'], ['validate']]) {
        const refused = runCli(dir, 'revisions', ...args, '--file', file);
        expect(refused.status).toBe(2);
        expect(refused.error).toEqual({ code: 'FILE_NOT_UTF8', message: SENTENCE, exitCode: 2 });
      }
    }
    expect(everyFile(dir)).toEqual(before);
  });

  it('accepts nothing: a person’s, an agent’s on their instruction, a batch', () => {
    const { dir } = paper('utf8');
    const made = runCli(
      dir,
      'revisions',
      'propose',
      '--file',
      proposal([
        ['plain.tex', 'plain words', 'few words'],
        ['results.tex', 'is short', 'is brief'],
      ]),
    ).data as { batch: { batchId: string }; revisions: Array<{ revisionId: string }> };
    const id = made.revisions[1]!.revisionId;
    writePaper(dir, 'latin1');
    const asked = ['--on-behalf-of', 'Pat', '--instruction', 'accept it'];
    const before = everyFile(dir);
    for (const args of [
      ['revisions', 'accept', id, '--human-confirm'],
      ['revisions', 'accept', id, '--actor-kind', 'agent', ...asked],
      ['batch', 'accept', made.batch.batchId, '--human-confirm'],
      ['batch', 'accept', made.batch.batchId, '--actor-kind', 'agent', ...asked],
    ]) {
      const refused = runCli(dir, ...args);
      expect(refused.error).toEqual({ code: 'FILE_NOT_UTF8', message: SENTENCE, exitCode: 2 });
    }
    expect(everyFile(dir)).toEqual(before);
  });

  it('status and verify name the files once', () => {
    const { dir } = paper('windows-1252');
    const files = ['main.tex', 'refs.bib', 'results.tex'];
    const { notUtf8 } = runCli(dir, 'status').data as {
      notUtf8: { files: string[]; message: string };
    };
    expect(notUtf8.files).toEqual(files);
    expect(notUtf8.message).toMatch(
      /^main\.tex, refs\.bib and results\.tex are not saved as UTF-8/,
    );
    const { findings } = runCli(dir, 'verify').data as {
      findings: Array<{ code: string; severity: string; details?: { relPaths?: string[] } }>;
    };
    const named = findings.filter((finding) => finding.code === 'FILE_NOT_UTF8');
    expect(named).toHaveLength(1);
    expect(named[0]).toMatchObject({ severity: 'warning', details: { relPaths: files } });
  });

  it('status names the paper’s own package too, but not TeX Live’s', () => {
    const { dir } = paper('utf8');
    const main = path.join(dir, 'main.tex');
    const text = fs.readFileSync(main, 'utf8');
    fs.writeFileSync(main, text.replace('\\begin{', '\\usepackage{amsmath,local}\n\\begin{'));
    fs.writeFileSync(path.join(dir, 'local.sty'), encodeAs('latin1', '% Style de Zoë\n'));
    expect(runCli(dir, 'status').data).toMatchObject({ notUtf8: { files: ['local.sty'] } });
  });

  it('a healthy paper hears nothing of it, and a byte-order mark is no part of what is quoted', () => {
    const { dir, files } = paper('utf8-marked');
    expect(runCli(dir, 'status').data).not.toHaveProperty('notUtf8');
    const { anchor } = runCli(
      dir,
      'comments',
      'add',
      '--file',
      'results.tex',
      '--line',
      '1',
      '--body',
      'Results?',
    ).data as { anchor: { historical: { quote: string; from: number } } };
    expect(anchor.historical).toMatchObject({ quote: RESULTS_TEX.split('\n')[0], from: 0 });
    const { revisions } = runCli(
      dir,
      'revisions',
      'propose',
      '--file',
      proposal([['main.tex', PASSAGE, 'A passage']]),
    ).data as { revisions: Array<{ revisionId: string }> };
    runCli(dir, 'revisions', 'accept', revisions[0]!.revisionId, '--human-confirm');
    expect(fs.readFileSync(path.join(dir, 'main.tex'))).toEqual(
      spliced(files['main.tex']!, PASSAGE, 'A passage'),
    );
  });
});
