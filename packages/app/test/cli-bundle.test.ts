/** The palimtex CLI as the app ships it: a folder of its own, without the repository beside it. */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, expect, it } from 'vitest';
import { putPdf } from '../../core/test/support/invented-pdfs.js';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-cli-bundle-')));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

it('reads the PDF of a reference with nothing installed but the app', async () => {
  const node = (script: string, args: string[], env?: NodeJS.ProcessEnv) =>
    promisify(execFile)(process.execPath, [script, ...args], {
      cwd: temp,
      ...(env ? { env } : {}),
    });
  const cli = path.join(temp, 'cli');
  await node(fileURLToPath(new URL('support/built-cli.mjs', import.meta.url)), [cli]);
  const paper = path.join(temp, 'paper');
  fs.mkdirSync(paper);
  fs.writeFileSync(
    path.join(paper, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nHello.\n\\bibliography{refs}\n\\end{document}\n',
  );
  fs.writeFileSync(path.join(paper, 'refs.bib'), '@article{holm31, title = {Quiet Lanterns}}\n');
  await putPdf(path.join(paper, 'bib_pdfs'), 'holm31.pdf', {
    pages: [['Lanterns made no difference.']],
  });

  const { stdout } = await node(
    path.join(cli, 'palimtex.mjs'),
    [`--project=${paper}`, 'references', 'read', 'holm31'],
    { PATH: '', PALIMTEX_MACHINE_DIR: path.join(temp, 'machine') },
  );
  expect(JSON.parse(stdout)).toMatchObject({
    ok: true,
    data: { key: 'holm31', pages: [{ page: 1, text: 'Lanterns made no difference.' }] },
  });
}, 60_000);
