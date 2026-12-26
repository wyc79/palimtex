import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasProjectConfig, initProject, transact } from '@palimtex/core';
import {
  ProjectInitializationGate,
  initializeExtensionProject,
} from '../src/project-initialization.js';
import { ProjectUpdates } from '../src/project-updates.js';

vi.mock('vscode', () => ({}));

const tempDirs: string[] = [];

function makeProjectContainer(): { container: string; project: string } {
  const container = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-init-gate-'));
  const project = path.join(container, 'paper');
  fs.mkdirSync(project);
  tempDirs.push(container);
  return { container, project };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('extension project initialization', () => {
  it('recognizes an existing project without prompting or rewriting its config', async () => {
    const { project } = makeProjectContainer();
    fs.writeFileSync(path.join(project, 'main.tex'), '\\documentclass{article}\n', 'utf8');
    initProject(project, { historyMode: 'single' });
    const configPath = path.join(project, 'palimtex', 'config.json');
    const before = fs.readFileSync(configPath, 'utf8');
    const gate = new ProjectInitializationGate(() => 'per-user');

    const ready = await gate.ensure(project, () => {
      throw new Error('existing projects must not prompt');
    });

    expect(ready).toBe(true);
    expect(hasProjectConfig(project)).toBe(true);
    expect(fs.readFileSync(configPath, 'utf8')).toBe(before);
  });

  it('initializes only the selected root after explicit consent', async () => {
    const { container, project } = makeProjectContainer();
    fs.writeFileSync(path.join(project, 'paper.tex'), '\\documentclass{article}\n', 'utf8');
    const gate = new ProjectInitializationGate(() => 'per-user');

    expect(await gate.ensure(project, async () => 'initialize')).toBe(true);

    const config = JSON.parse(
      fs.readFileSync(path.join(project, 'palimtex', 'config.json'), 'utf8'),
    ) as { rootTex: string; historyMode: string };
    expect(config).toMatchObject({ rootTex: 'paper.tex', historyMode: 'per-user' });
    expect(fs.existsSync(path.join(container, 'palimtex'))).toBe(false);
  });

  it.each([
    ['Not Now', 'not-now' as const],
    ['dismissal', undefined],
  ])('leaves the project untouched after %s', async (_label, choice) => {
    const { project } = makeProjectContainer();
    fs.writeFileSync(path.join(project, 'main.tex'), '\\documentclass{article}\n', 'utf8');
    const gate = new ProjectInitializationGate(() => 'per-user');

    expect(await gate.ensure(project, async () => choice)).toBe(false);
    expect(fs.existsSync(path.join(project, 'palimtex'))).toBe(false);
  });

  it('refuses to set up a folder without a manuscript and leaves nothing behind (P5)', () => {
    const { project } = makeProjectContainer();

    expect(() => initializeExtensionProject(project, 'single')).toThrow(/No root \.tex/);
    expect(fs.existsSync(path.join(project, 'palimtex'))).toBe(false);
  });

  it('asks which documents are main and supplementary when the folder has several (#9)', async () => {
    const { project } = makeProjectContainer();
    fs.mkdirSync(path.join(project, 'src', 'backup_old'), { recursive: true });
    for (const rel of ['src/article.tex', 'src/supplement.tex', 'src/backup_old/article_old.tex']) {
      fs.writeFileSync(path.join(project, rel), '\\documentclass{article}\n', 'utf8');
    }
    const seen: string[][] = [];
    const gate = new ProjectInitializationGate(
      () => 'per-user',
      async (_root, candidates) => {
        seen.push(candidates.map((c) => `${c.path}:${c.suggestedRole}`));
        return [
          { path: 'src/article.tex', role: 'main' },
          { path: 'src/supplement.tex', role: 'supplement' },
        ];
      },
    );

    expect(await gate.ensure(project, async () => 'initialize')).toBe(true);
    expect(seen).toEqual([
      [
        'src/article.tex:main',
        'src/backup_old/article_old.tex:ignore',
        'src/supplement.tex:supplement',
      ],
    ]);
    const config = JSON.parse(
      fs.readFileSync(path.join(project, 'palimtex', 'config.json'), 'utf8'),
    ) as { rootTex: string; roots: Array<{ path: string; role: string }> };
    expect(config.rootTex).toBe('src/article.tex');
    expect(config.roots.map((r) => r.role)).toEqual(['main', 'supplement']);
  });

  it('does not ask when one document is the obvious main text, and cancelling the choice sets nothing up', async () => {
    const { project } = makeProjectContainer();
    fs.writeFileSync(path.join(project, 'paper.tex'), '\\documentclass{article}\n', 'utf8');
    let asked = 0;
    const gate = new ProjectInitializationGate(
      () => 'per-user',
      async () => {
        asked += 1;
        return undefined;
      },
    );
    expect(await gate.ensure(project, async () => 'initialize')).toBe(true);
    expect(asked).toBe(0);

    const other = makeProjectContainer().project;
    fs.writeFileSync(path.join(other, 'main.tex'), '\\documentclass{article}\n', 'utf8');
    fs.writeFileSync(path.join(other, 'supplement.tex'), '\\documentclass{article}\n', 'utf8');
    expect(await gate.ensure(other, async () => 'initialize')).toBe(false);
    expect(asked).toBe(1);
    expect(fs.existsSync(path.join(other, 'palimtex'))).toBe(false);
  });

  it('shares one consent prompt across concurrent entry points for the same root', async () => {
    const { project } = makeProjectContainer();
    fs.writeFileSync(path.join(project, 'main.tex'), '\\documentclass{article}\n', 'utf8');
    const gate = new ProjectInitializationGate(() => 'per-user');
    let promptCount = 0;
    let resolveChoice!: (choice: 'initialize') => void;
    const choice = new Promise<'initialize'>((resolve) => {
      resolveChoice = resolve;
    });
    const requestConsent = () => {
      promptCount += 1;
      return choice;
    };

    const first = gate.ensure(project, requestConsent);
    const second = gate.ensure(path.join(project, '.'), requestConsent);
    resolveChoice('initialize');

    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(promptCount).toBe(1);
  });

  it('starts to watch a paper once it has a history, whichever file that is in', () => {
    const dir = makeProjectContainer().project;
    const updates = new ProjectUpdates({ apply: async () => undefined, log: () => undefined });
    expect(updates.watch(dir)).toBe(true);
    // Not set up yet: there is nothing to watch.
    expect(updates.watch(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, 'main.tex'), '\\documentclass{article}\n', 'utf8');
    initProject(dir, { historyMode: 'per-user' });
    transact(dir, { kind: 'human', name: 'alice' }, () => [
      { type: 'round.started', payload: { roundId: 'R-alice-001', name: 'R1' } },
    ]);
    expect(updates.watch(dir)).toBe(true);
    expect(updates.watch(dir)).toBe(false);
    updates.dispose();
  });
});
