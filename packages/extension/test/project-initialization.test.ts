import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initProject } from '@palimtex/core';
import {
  ProjectInitializationGate,
  hasPalimtexConfig,
  initializeExtensionProject,
} from '../src/project-initialization.js';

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
    expect(hasPalimtexConfig(project)).toBe(true);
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

  it('falls back to main.tex when root discovery cannot find a manuscript', () => {
    const { project } = makeProjectContainer();

    const result = initializeExtensionProject(project, 'single');

    expect(result.config.rootTex).toBe('main.tex');
    expect(result.config.historyMode).toBe('single');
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
});
