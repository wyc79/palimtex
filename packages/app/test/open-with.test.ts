/**
 * KF-D61: a paper's Markdown files are notes: listed on the left side, edited here, or opened in
 * an app of the person's choice. Nothing here opens an app: the platform's part is a stand-in,
 * or a copy of what macOS lists.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PaperReader } from '../src/host/paper.js';
import { projectDocuments } from '../src/host/setup.js';
import { AppStateStore } from '../src/main/app-state.js';
import { platformFor } from '../src/platform/index.js';
import { usableApps } from '../src/platform/apps.js';
import { OTHER_APP, isMarkdown, type InstalledApp } from '../src/shared/open-with.js';
import { appMenu, noteMenu, openLabel } from '../src/workbench/open-with.js';

vi.mock('electron', () => ({ protocol: {} }));
const { OpenWith } = await import('../src/main/open-with.js');

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-open-with-'));
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const INK: InstalledApp = { id: path.join(temp, 'Ink.app'), name: 'Ink' };
const PLAIN: InstalledApp = { id: '/System/Applications/Plain.app', name: 'Plain' };

describe('KF-D61 "once you open a Markdown, you are able to choose which app you want to use"', () => {
  const folder = path.join(temp, 'paper');
  let count = 0;
  let stateFile: string;
  let opened: [string, string][];
  let listed: () => Promise<InstalledApp[]>;

  const openWith = (more: object = {}) =>
    new OpenWith({
      platform: {
        id: 'darwin',
        appsFor: () => listed(),
        openIn: async (file, app) => void opened.push([path.relative(folder, file), app]),
        ...more,
      },
      store: new AppStateStore(stateFile),
      log: () => undefined,
    });
  const noAnswer = () => Promise.resolve(undefined);

  beforeEach(() => {
    fs.mkdirSync(path.join(folder, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'notes', 'reply.md'), '# Reply\n');
    fs.writeFileSync(path.join(folder, 'main.tex'), 'x');
    fs.mkdirSync(INK.id, { recursive: true });
    fs.writeFileSync(path.join(temp, 'outside.md'), 'x');
    stateFile = path.join(temp, `state-${++count}.json`);
    opened = [];
    listed = () => Promise.resolve([PLAIN, INK]);
  });

  it('original: offers the system’s choice first, opens the one chosen, and offers that one first from then on', async () => {
    const first = openWith();
    const apps = await first.appsFor(folder, 'notes/reply.md');
    expect(openLabel(apps)).toBe('Open in Plain');
    expect(appMenu(apps).map((item) => item.label ?? '—')).toEqual(['Plain', 'Ink', '—', 'Other…']);
    await first.open(folder, 'notes/reply.md', INK.id, noAnswer);
    expect(opened).toEqual([['notes/reply.md', INK.id]]);
    // After a restart too.
    expect(openLabel(await openWith().appsFor(folder, 'notes/reply.md'))).toBe('Open in Ink');
  });

  it('its menu says how the note is shown here, then the apps (KF D75)', () => {
    const shown = (plain: boolean) =>
      noteMenu([PLAIN, INK], plain).map(
        (item) => `${item.checked ? '✓ ' : ''}${item.label ?? '—'}`,
      );
    expect(shown(false)).toEqual([
      '✓ Formatted',
      'Plain Markdown',
      '—',
      'Plain',
      'Ink',
      '—',
      'Other…',
    ]);
    expect(shown(true).slice(0, 2)).toEqual(['Formatted', '✓ Plain Markdown']);
  });

  it('v1: Other… asks for an app; the one picked is offered afterwards, and no pick opens nothing', async () => {
    const other = openWith();
    await other.open(folder, 'notes/reply.md', OTHER_APP, noAnswer);
    expect(opened).toEqual([]);
    const picked = path.join(folder, 'Quill.app');
    fs.mkdirSync(picked, { recursive: true });
    await other.open(folder, 'notes/reply.md', OTHER_APP, () => Promise.resolve(picked));
    expect(opened).toEqual([['notes/reply.md', picked]]);
    expect((await other.appsFor(folder, 'notes/reply.md')).map((app) => app.name)).toEqual([
      'Quill',
      'Plain',
      'Ink',
    ]);
    // An app removed since is not offered.
    fs.rmSync(picked, { recursive: true });
    expect(await other.appsFor(folder, 'notes/reply.md')).toEqual([PLAIN, INK]);
  });

  it('v2: only the paper’s own Markdown files, and only in an app that was offered', async () => {
    const guarded = openWith();
    for (const file of ['../outside.md', path.join(temp, 'outside.md'), 'main.tex', 'gone.md']) {
      await expect(guarded.appsFor(folder, file)).rejects.toThrow(/no note/);
      await expect(guarded.open(folder, file, INK.id, noAnswer)).rejects.toThrow(/no note/);
    }
    await expect(guarded.appsFor(undefined, 'notes/reply.md')).rejects.toThrow(/no note/);
    await expect(
      guarded.open(folder, 'notes/reply.md', '/tmp/Unknown.app', noAnswer),
    ).rejects.toThrow(/not on this computer/);
    expect(opened).toEqual([]);
  });

  it('v3: where the system cannot list apps, the button asks for one instead', async () => {
    listed = () => Promise.reject(new Error('osascript: not permitted'));
    const apps = await openWith().appsFor(folder, 'notes/reply.md');
    expect([apps, openLabel(apps)]).toEqual([[], 'Open in another app…']);
    // Windows has a question of its own.
    const asked: string[] = [];
    const windows = openWith({ askWhichApp: async (file: string) => void asked.push(file) });
    await windows.open(folder, 'notes/reply.md', OTHER_APP, noAnswer);
    expect(asked).toEqual([path.join(folder, 'notes', 'reply.md')]);
    expect(await platformFor('win32').appsFor('C:\\paper\\note.md')).toEqual([]);
    expect(platformFor('win32').askWhichApp).toBeDefined();
  });

  it('v4: of what macOS lists, the apps a person would look for, each once', () => {
    expect(
      usableApps(
        [
          '/Applications/Ink.app',
          '/Applications/Ink.app',
          '/Applications/Tools/Set.app',
          '/Applications/Maker.app/Contents/Applications/Gauge.app',
          '/Users/ana/code/.cache/Ink.app',
          '/Library/Application Support/Agent/Helper.app',
          '/System/Applications/Plain.app',
          '/Users/ana/Applications/Own.app',
          '/Applications/PalimTeX.app',
        ],
        '/Users/ana',
      ).map((app) => app.name),
    ).toEqual(['Ink', 'Set', 'Plain', 'Own']);
  });

  it('v5: a long list is cut, with Other… after it', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      id: `/Applications/A${i}.app`,
      name: `A${i}`,
    }));
    const menu = appMenu(many);
    expect(menu).toHaveLength(10);
    expect(menu.at(-1)).toEqual({ id: OTHER_APP, label: 'Other…' });
  });

  it('v6: the left side lists the paper’s Markdown files, the latest first, without PalimTeX’s own or hidden ones', async () => {
    const paper = path.join(temp, 'with-notes');
    fs.cpSync(path.join(REPO, 'tests', 'fixtures', 'basic-paper'), paper, { recursive: true });
    const note = (relPath: string, day: number) => {
      const file = path.join(paper, ...relPath.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '# Note\n');
      fs.utimesSync(file, new Date(2026, 0, day), new Date(2026, 0, day));
    };
    note('plan.md', 1);
    note('notes/Reply to reviewers.markdown', 3);
    note('notes/ideas.MD', 2);
    note('palimtex/agent/notes.md', 4);
    note('.cache/tool.md', 5);
    const reader = new PaperReader(paper);
    const { notes } = await reader.read(await projectDocuments(paper, reader.files));
    expect(notes).toEqual(['notes/Reply to reviewers.markdown', 'notes/ideas.MD', 'plan.md']);
    expect([isMarkdown('a.md'), isMarkdown('a.mdx'), isMarkdown('md')]).toEqual([
      true,
      false,
      false,
    ]);
  });
});
