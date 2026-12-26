/**
 * The kept texts of a paper through the real command line: listed, printed, compared with the file
 * as it is, and put back by a person or by an agent on their quoted words (0.2).
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { addCheckpoint, initProject, keepFileText, keptTextName } from '@palimtex/core';

const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const BASIC_PAPER = fileURLToPath(new URL('../../../tests/fixtures/basic-paper', import.meta.url));
const INTRO = 'sections/introduction.tex';
const SYSTEM = { kind: 'system' as const, name: 'palimtex' };
const ON_REQUEST = [
  ...['--actor-kind', 'agent', '--author', 'helper-agent', '--on-behalf-of', 'mira'],
  ...['--instruction', 'put my own words back'],
];
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function cli(dir: string, ...args: string[]) {
  const { status, stdout, stderr } = spawnSync(
    process.execPath,
    [CLI_BIN, '--project', dir, ...args],
    { encoding: 'utf8' },
  );
  if (!stdout.trim()) throw new Error(`No answer (exit ${status}): ${stderr}`);
  const { data, error } = JSON.parse(stdout) as {
    data?: Record<string, unknown>;
    error?: { code: string; message: string };
  };
  return { status, data, error };
}

function paper(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cli-kept-'));
  tempDirs.push(dir);
  fs.cpSync(BASIC_PAPER, dir, { recursive: true });
  initProject(dir, { rootTex: 'main.tex' });
  return dir;
}

async function keep(dir: string, file: string, text: string, from: 'typed' | 'other-program') {
  const now = new Date(2026, 10, 20, 9, from === 'typed' ? 6 : 5);
  const name = keptTextName(file, from, now);
  const kept = await keepFileText(dir, SYSTEM, {
    ...{ file: path.join(dir, file), data: Buffer.from(text), name, now },
  });
  return kept!.checkpointId;
}

const textOf = (dir: string, file: string) => fs.readFileSync(path.join(dir, file), 'utf8');

describe('palimtex kept-texts', () => {
  it('lists which file, whose text and when; of one file only when asked', async () => {
    const dir = paper();
    const theirs = await keep(dir, INTRO, 'Their words.\n', 'other-program');
    const mine = await keep(dir, 'references.bib', '@misc{mine}\n', 'typed');
    addCheckpoint(dir, { kind: 'human', name: 'mira' }, { name: 'Sent' });
    const { data } = cli(dir, 'kept-texts', 'list');
    expect(data!.keptTexts).toEqual([
      expect.objectContaining({
        id: mine,
        file: 'references.bib',
        whose: 'as typed here, not saved',
      }),
      expect.objectContaining({
        id: theirs,
        file: INTRO,
        whose: 'as another program wrote it',
        keptAt: new Date(2026, 10, 20, 9, 5).toISOString(),
        documents: ['main.tex'],
      }),
    ]);
    const ofIntro = cli(dir, 'kept-texts', 'list', '--file', `./${INTRO}`).data!;
    expect((ofIntro.keptTexts as { id: string }[]).map(({ id }) => id)).toEqual([theirs]);
    expect(cli(paper(), 'kept-texts', 'list').data).toEqual({ keptTexts: [] });
  });

  it('prints one, or what putting it back would change; a bibliography under biblatex too', async () => {
    const dir = paper();
    fs.writeFileSync(
      path.join(dir, 'main.tex'),
      textOf(dir, 'main.tex')
        .replace(
          '\\begin{document}',
          '\\usepackage{biblatex}\n\\addbibresource{references.bib}\n$&',
        )
        .replace(
          /\\bibliographystyle\{plain\}\s*\\bibliography\{references\}/,
          '\\printbibliography',
        ),
    );
    expect(textOf(dir, 'main.tex')).toMatch(/\\addbibresource[^]*\\printbibliography/);
    const now = textOf(dir, 'references.bib');
    const kept = now.replace(/title\s*=\s*\{/, (start) => `${start}Another `);
    expect(kept).not.toBe(now);
    const id = await keep(dir, 'references.bib', kept, 'other-program');
    expect(cli(dir, 'kept-texts', 'show', id).data).toMatchObject({
      file: 'references.bib',
      text: kept,
    });
    const { diff } = cli(dir, 'kept-texts', 'show', id, '--diff').data as { diff: string };
    const changed = diff.split('\n').filter((line) => /^[-+](?![-+])/.test(line));
    expect(changed).toHaveLength(2);
    expect(changed[0]).toMatch(/^-.*\{(?!Another)/);
    expect(changed[1]).toMatch(/^\+.*\{Another /);
    expect(textOf(dir, 'references.bib')).toBe(now);
    fs.rmSync(path.join(dir, 'references.bib'));
    expect(cli(dir, 'kept-texts', 'show', id, '--diff').error).toMatchObject({
      code: 'FILE_NOT_THERE',
      message: 'There is no references.bib in the paper now.',
    });
  });

  it('puts one back for a person who confirms it, and the replaced one the same way', async () => {
    const dir = paper();
    const before = textOf(dir, INTRO);
    const id = await keep(dir, INTRO, 'Their words.\n', 'other-program');
    const unsure = cli(dir, 'kept-texts', 'put-back', id);
    expect([unsure.status, unsure.error!.code]).toEqual([2, 'HUMAN_CONFIRM_REQUIRED']);
    expect(textOf(dir, INTRO)).toBe(before);

    const { data } = cli(dir, 'kept-texts', 'put-back', id, '--author', 'mira', '--human-confirm');
    expect(textOf(dir, INTRO)).toBe('Their words.\n');
    const replaced = data!.replaced as { id: string; whose: string };
    expect(data).toMatchObject({ file: INTRO, putBack: { id } });
    expect(replaced.whose).toBe('as it was before a kept text was put back');
    expect(cli(dir, 'kept-texts', 'put-back', replaced.id, '--human-confirm').status).toBe(0);
    expect(textOf(dir, INTRO)).toBe(before);
  });

  it('for an agent only on the person’s quoted words, and not where agents may not decide', async () => {
    const dir = paper();
    const before = textOf(dir, INTRO);
    const id = await keep(dir, INTRO, 'Their words.\n', 'other-program');
    const put = (...options: string[]) => cli(dir, 'kept-texts', 'put-back', id, ...options);
    expect(put('--actor-kind', 'agent').error!.code).toBe('HUMAN_APPROVAL_REQUIRED');
    expect(put(...ON_REQUEST, '--human-confirm').error!.code).toBe('INVALID_OPTIONS');
    const settings = path.join(dir, 'palimtex', 'config.json');
    const allowed = fs.readFileSync(settings, 'utf8');
    fs.writeFileSync(
      settings,
      JSON.stringify({ ...JSON.parse(allowed), review: { delegatedDecisions: 'off' } }),
    );
    expect(put(...ON_REQUEST).error!.code).toBe('DELEGATED_DECISIONS_OFF');
    expect(textOf(dir, INTRO)).toBe(before);
    fs.writeFileSync(
      settings,
      JSON.stringify({ ...JSON.parse(allowed), review: { delegatedDecisions: 'allowed' } }),
    );
    expect(put(...ON_REQUEST).data).toMatchObject({ file: INTRO });
    expect(textOf(dir, INTRO)).toBe('Their words.\n');
  });

  it('says when there is none of that name, or it is a checkpoint of the whole paper', () => {
    const dir = paper();
    addCheckpoint(dir, { kind: 'human', name: 'mira' }, { name: 'Sent' });
    expect(cli(dir, 'kept-texts', 'show', 'CKP-009').error).toMatchObject({
      code: 'KEPT_TEXT_NOT_FOUND',
      message: 'There is no kept text CKP-009.',
    });
    expect(cli(dir, 'kept-texts', 'show', 'Sent').error!.message).toMatch(/not a kept text/);
  });
});
