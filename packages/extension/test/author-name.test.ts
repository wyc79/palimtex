/**
 * Who the person at this computer is in a paper: the one name taken over from the older setting,
 * the question before a first entry under a name that another computer has, and the notice when
 * two computers turn out to have the same.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MACHINE_DIR_ENV,
  createComment,
  displayName,
  earlierNames,
  initProject,
  readCurrentState,
  setDisplayName,
} from '@palimtex/core';

vi.mock('vscode', async () => (await import('./support/vscode-pdf-host.js')).vscodeModule);
const { vscodeState } = await import('./support/vscode-pdf-host.js');
const { askForName, authorIn, mustAskForName, takeOverAuthorName, tellOfSameName } =
  await import('../src/author-name.js');
const { openSidebar } = await import('./support/sidebar-view.js');
const vscode = await import('vscode');

const tempDirs: string[] = [];
const here = process.env[MACHINE_DIR_ENV];
const on = (computer: string) => {
  process.env[MACHINE_DIR_ENV] = path.join(tempDirs[0]!, computer);
};
beforeEach(() => {
  tempDir();
  on('desk');
});
afterEach(() => {
  vi.restoreAllMocks();
  process.env[MACHINE_DIR_ENV] = here;
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
function tempDir(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-author-')));
  tempDirs.push(dir);
  return dir;
}
function paper(): string {
  const root = tempDir();
  fs.writeFileSync(
    path.join(root, 'main.tex'),
    '\\documentclass{article}\n\\begin{document}\nBoats leave at noon.\n\\end{document}\n',
  );
  initProject(root, { rootTex: 'main.tex' });
  return root;
}
const comment = (root: string, body: string) =>
  createComment(root, authorIn(root), { body, anchor: { relPath: 'main.tex', from: 40, to: 45 } })
    .commentId;
const authors = (root: string) =>
  [...readCurrentState(root).comments.values()].map(({ body, author }) => [body, author.name]);
/** What the person answers when they are asked for a name; what they were asked. */
function answers(...given: Array<string | undefined>) {
  const asked: Array<{ prompt?: string; value?: string }> = [];
  vi.spyOn(vscode.window, 'showInputBox').mockImplementation(async (options) => {
    asked.push({ prompt: options!.prompt!, value: options!.value! });
    return given.shift();
  });
  return asked;
}

describe('the person’s name', () => {
  it('is taken over once from the older setting, and that is not used after', () => {
    vscodeState.settings['authorName'] = ' Ann ';
    takeOverAuthorName();
    expect(displayName()).toBe('Ann');
    vscodeState.settings['authorName'] = 'Somebody Else';
    takeOverAuthorName();
    expect(authorIn()).toEqual({ kind: 'human', name: 'Ann' });
    delete vscodeState.settings['authorName'];
  });

  it('is not taken from a folder’s shared settings: a co-author’s came with the folder', () => {
    const settings = vscode.workspace.getConfiguration('palimtex');
    vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({
      ...settings,
      get: () => 'Co-author',
      inspect: () => ({ key: 'authorName', workspaceValue: 'Co-author' }),
    } as never);
    takeOverAuthorName();
    expect(displayName()).toBeUndefined();
    expect(earlierNames()).not.toContain('Co-author');
  });

  it('taken by another computer: asked for before the first entry, a free one offered', async () => {
    const root = paper();
    setDisplayName('Ann');
    const asked = comment(root, 'At the desk.');
    on('laptop');
    setDisplayName('Ann');
    const questions = answers('Ann 2');
    // Two things written at once wait for one answer.
    await Promise.all([askForName(root), askForName(root)]);
    expect(questions).toEqual([
      { prompt: expect.stringContaining('“Ann” is already used in this paper'), value: 'Ann 2' },
    ]);
    comment(root, 'On the laptop.');
    expect(authors(root)).toEqual([
      ['At the desk.', 'Ann'],
      ['On the laptop.', 'Ann 2'],
    ]);
    await askForName(root);
    expect(questions).toHaveLength(1);
    expect(displayName()).toBe('Ann');
    expect(asked).toBeTruthy();
  });

  it('cancelled: nothing is written, and the view says why; not asked again while typing', async () => {
    const root = paper();
    setDisplayName('Ann');
    const id = comment(root, 'At the desk.');
    on('laptop');
    setDisplayName('Ann');
    const questions = answers(undefined, undefined);
    const sidebar = openSidebar(root, authorIn(root), { resolveAuthor: authorIn });
    await sidebar.send({
      ...{ type: 'comment.reply', commentId: id, body: 'A reply.', requestId: 'reply-1' },
    });
    expect(questions).toHaveLength(1);
    expect(readCurrentState(root).comments.get(id)!.replies).toEqual([]);
    expect(sidebar.posted).toContainEqual(
      expect.objectContaining({
        type: 'sidebar.error',
        requestId: 'reply-1',
        message:
          '“Ann” is already used in this paper from another computer. Choose another name, such as “Ann 2”, under Display name in PalimTeX Settings. Nothing was written.',
      }),
    );
    // As they go on typing it is not asked again; a click asks.
    expect(mustAskForName(root, true)).toBe(false);
    expect(mustAskForName(root)).toBe(true);
    await askForName(root);
    expect(questions).toHaveLength(2);
  });

  it('two computers that took one before they met: said once, and another can be chosen', async () => {
    const root = paper();
    const users = path.join(root, 'palimtex', 'history', 'users');
    setDisplayName('Ann');
    comment(root, 'At the desk.');
    const [file] = fs.readdirSync(users) as [string];
    fs.renameSync(path.join(users, file), path.join(root, file));
    on('laptop');
    setDisplayName('Ann');
    comment(root, 'On the laptop.');
    const said = vi
      .spyOn(vscode.window, 'showWarningMessage')
      .mockResolvedValue('Choose Another Name…' as never);
    await tellOfSameName(root);
    expect(said).not.toHaveBeenCalled();

    fs.renameSync(path.join(root, file), path.join(users, file));
    const questions = answers('Ann on the road');
    await tellOfSameName(root);
    expect(said.mock.calls[0]![0]).toMatch(/Two computers write as “Ann” in this paper/);
    expect(questions[0]!.value).toMatch(/^Ann [23]$/);
    expect(
      authors(root)
        .map(([, name]) => name)
        .sort(),
    ).toEqual(['Ann', 'Ann on the road']);
    await tellOfSameName(root);
    expect(said).toHaveBeenCalledTimes(1);
  });
});
