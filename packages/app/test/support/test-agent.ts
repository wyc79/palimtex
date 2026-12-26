/**
 * The built-in agent as a window sets it up, with a person, dialogs and a Terminal tab that do
 * nothing unless a test says what: its tools on a paper, and its service on Pi's scripted model
 * (./scripted-pi.ts).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initProject } from '@palimtex/core';
import type { AgentEngine, AgentTool } from '../../src/agent/engine.js';
import { createPaperTools, type PaperToolsOptions } from '../../src/agent/paper-tools.js';
import { AgentService, type AgentServiceOptions } from '../../src/agent/service.js';
import { findFiles } from '../../src/host/files.js';
import { PaperReader } from '../../src/host/paper.js';
import { projectDocuments } from '../../src/host/setup.js';
import type { AgentItem } from '../../src/shared/agent.js';

export const REPO = fileURLToPath(new URL('../../../../', import.meta.url));
export const CLI = path.join(REPO, 'packages', 'cli', 'dist', 'index.js');

/** A copy of the invented article, set up for review unless told otherwise. */
export function copyPaper(folder: string, options: { reviewed: boolean }): string {
  fs.cpSync(path.join(REPO, 'tests', 'fixtures', 'basic-paper'), folder, { recursive: true });
  if (options.reviewed) initProject(folder, { rootTex: 'main.tex' });
  return folder;
}

export function testTools(root: string, more: Partial<PaperToolsOptions> = {}): AgentTool[] {
  return createPaperTools({
    root,
    setUp: () => Promise.resolve(false),
    cli: { execPath: process.execPath, script: CLI, env: process.env },
    readPaper: async () => {
      const reader = new PaperReader(root);
      return reader.read(await projectDocuments(root, reader.files));
    },
    findFiles: () => findFiles(root),
    // As the app's main process gives it (`pictureToLookAt`, main-helpers.test.ts).
    readPicture: (file) =>
      Promise.resolve(
        file.endsWith('.png')
          ? { data: fs.readFileSync(file).toString('base64'), mimeType: 'image/png' }
          : undefined,
      ),
    onNotesChanged: () => undefined,
    commands: {
      env: process.env,
      personName: () => 'Ana',
      onSaved: () => () => undefined,
    },
    ...more,
  });
}

export function testService(
  options: { folder: string; dataDir: string; loadEngine(): Promise<AgentEngine> },
  more: Partial<AgentServiceOptions> = {},
): AgentService {
  return new AgentService({
    ...options,
    instructionsFile: path.join(options.dataDir, 'everywhere.md'),
    setUp: () => Promise.resolve(false),
    createTools: (root, onNotesChanged, messagePicture) =>
      testTools(root, { onNotesChanged, messagePicture }),
    readSettings: () => ({
      sendTo: 'chat',
      rounds: 'continue',
      model: undefined,
      helper: undefined,
    }),
    writeSetting: () => Promise.resolve(),
    openPage: () => undefined,
    passageNow: (passage) => Promise.resolve(passage),
    showItem: () => Promise.resolve(true),
    sendToTerminal: () => Promise.resolve(),
    askWhereToSave: () => Promise.resolve(undefined),
    askWhichToOpen: () => Promise.resolve(undefined),
    askWhichFolder: () => Promise.resolve(undefined),
    skills: {
      folder: path.join(options.dataDir, 'skills'),
      settingsFile: path.join(options.dataDir, 'skills.json'),
      home: path.join(options.dataDir, 'home'),
      fetch: () => Promise.reject(new Error('No network in tests.')),
    },
    personName: () => 'Ana',
    tellState: () => undefined,
    tellItem: () => undefined,
    tellMemory: () => undefined,
    log: () => undefined,
    ...more,
  });
}

/** The conversation in view once nothing is running or waiting to be sent in it. */
export async function settled(service: AgentService): Promise<AgentItem[]> {
  for (;;) {
    const state = await service.state();
    if (!state.running) return state.items;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
