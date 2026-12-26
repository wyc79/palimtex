/** Pictures in comments through the built CLI: attached with `--picture`, and given to an agent. */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { initProject, requestAgent, transact } from '@palimtex/core';
import { makePng } from '../../core/test/support/images.js';

const CLI_BIN = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-pictures-cli-')));
const paper = path.join(temp, 'paper');

interface Listed {
  picture: string;
  name?: string;
  path?: string;
  missing?: string;
}
interface Envelope {
  ok: boolean;
  data: Record<string, unknown> & { commentId: string; pictures: Listed[] };
  error?: { code: string; message: string };
}

/** Run where the pictures are: a path is taken from there. */
function palimtex(...args: string[]): Envelope {
  const run = spawnSync(process.execPath, [CLI_BIN, '--project', paper, ...args], {
    encoding: 'utf8',
    cwd: temp,
  });
  return JSON.parse(run.stdout) as Envelope;
}

beforeAll(() => {
  fs.mkdirSync(paper);
  fs.writeFileSync(
    path.join(paper, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nThree lanterns.\n\\end{document}\n',
  );
  initProject(paper, { rootTex: 'main.tex' });
  fs.writeFileSync(path.join(temp, 'quay.png'), makePng({ width: 3, height: 2 }));
  fs.writeFileSync(path.join(temp, 'pier.png'), makePng({ width: 4, height: 2 }));
  fs.writeFileSync(path.join(temp, 'drawing.png'), '<svg/>');
});
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const place = ['--file', 'main.tex', '--quote', 'Three lanterns'];
const attachments = () => path.join(paper, 'palimtex', 'attachments');

describe('pictures in comments', () => {
  it('go with a comment and a reply, and every listing gives an agent their files', () => {
    const made = palimtex(
      ...['comments', 'add', ...place, '--body', 'As drawn here.'],
      ...['--picture', 'quay.png', '--picture', path.join(temp, 'pier.png')],
    );
    expect(made.ok).toBe(true);
    const { commentId } = made.data;
    const reply = palimtex(
      'comments',
      'reply',
      commentId,
      '--body',
      'Again.',
      '--picture',
      'quay.png',
    );
    expect(reply.ok).toBe(true);
    // Kept once, however often it is attached.
    expect(fs.readdirSync(attachments())).toHaveLength(2);

    const { data } = palimtex('comments', 'pictures', commentId);
    expect(data.pictures).toEqual([
      { picture: '1 of 2', name: 'quay.png', path: expect.stringContaining(attachments()) },
      { picture: '2 of 2', name: 'pier.png', path: expect.stringContaining(attachments()) },
    ]);
    expect(data.replies).toMatchObject([{ pictures: [{ picture: '1 of 1', name: 'quay.png' }] }]);
    expect(fs.readFileSync(data.pictures[0]!.path!)).toEqual(makePng({ width: 3, height: 2 }));

    const { requestId } = requestAgent(
      paper,
      { kind: 'human', name: 'ana' },
      { items: [{ commentId }], pictures: [{ data: makePng({ width: 5, height: 2 }) }] },
    );
    const file = data.pictures[0]!.path!;
    for (const listing of [
      ['comments', 'get', commentId],
      ['comments', 'list', '--open'],
      ['comments', 'list', '--open', '--brief'],
      ['comments', 'thread', commentId],
      ['requests', 'show', requestId],
    ]) {
      expect(JSON.stringify(palimtex(...listing).data)).toContain(JSON.stringify(file));
    }
    expect(palimtex('requests', 'show', requestId).data).toMatchObject({
      note: '(1 picture)',
      pictures: [{ picture: '1 of 1' }],
      comments: [{ pictures: [{ picture: '1 of 2' }, { picture: '2 of 2' }] }],
    });

    fs.rmSync(file);
    expect(palimtex('comments', 'pictures', commentId).data.pictures[0]).toEqual({
      picture: '1 of 2',
      name: 'quay.png',
      missing: expect.stringContaining('not in the paper’s folder on this computer'),
    });
  });

  it('are asked for by the comment’s number, or by what its card calls it', () => {
    const { commentId } = palimtex(
      ...['comments', 'add', ...place, '--body', 'And here.', '--author', 'Ana'],
      ...['--picture', 'pier.png'],
    ).data;
    const byNumber = palimtex('comments', 'pictures', commentId).data;
    expect(byNumber).toMatchObject({ commentId, shown: expect.stringMatching(/^Ana · \d+$/) });
    expect(byNumber.pictures).toHaveLength(1);
    const { numberNotes, ...byName } = palimtex(
      ...['comments', 'pictures', String(byNumber.shown)],
    ).data;
    expect(byName).toEqual(byNumber);
    expect(numberNotes).toEqual([
      `“${byNumber.shown}” was taken for ${commentId}, the comment “And here.”.`,
    ]);
  });

  it('are refused by what they are, with nothing saved', () => {
    const before = palimtex('comments', 'list').data;
    const add = (file: string) =>
      palimtex('comments', 'add', ...place, '--body', 'Words.', '--picture', file).error;
    expect(add('drawing.png')).toMatchObject({
      code: 'NOT_A_PICTURE',
      message: expect.stringContaining('“drawing.png” is not a PNG, JPEG, GIF or WebP picture'),
    });
    expect(add('nowhere.png')).toMatchObject({ code: 'PICTURE_NOT_FOUND' });
    fs.writeFileSync(path.join(temp, 'photo.jpg'), '');
    fs.truncateSync(path.join(temp, 'photo.jpg'), 12 * 1024 * 1024);
    expect(add('photo.jpg')).toMatchObject({
      code: 'PICTURE_TOO_LARGE',
      message: expect.stringContaining('“photo.jpg” is 12 MB. A picture can have up to 4 MB'),
    });
    expect(palimtex('comments', 'list').data).toEqual(before);
  });

  it('of an odd shape in the history stop no command', () => {
    transact(paper, { kind: 'human', name: 'ben' }, (state) => [
      {
        type: 'comment.replied',
        payload: { commentId: [...state.comments.keys()][0], reply: 'x' },
      },
    ]);
    for (const command of [
      ['comments', 'list'],
      ['comments', 'list', '--brief'],
      ['status'],
      ['verify'],
    ]) {
      expect([command.join(' '), palimtex(...command).error]).toEqual([
        command.join(' '),
        undefined,
      ]);
    }
  });
});
