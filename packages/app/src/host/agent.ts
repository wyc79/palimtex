/**
 * The built-in agent in a window's host: its service joined to this window (the paper, the
 * person's settings, the review's commands), its accounts kept by the main process, and Pi,
 * loaded from its own bundle the first time the Agent tab or a request needs it.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Credential, CredentialInfo, CredentialStore } from '@earendil-works/pi-ai';
import { toPosix, watched, type NewPicture } from '@palimtex/core';
import { agentDataDir } from '../agent/message-pictures.js';
import { createPaperTools } from '../agent/paper-tools.js';
import { AgentService, type AgentSettings } from '../agent/service.js';
import type { AgentEngine, ToolPicture } from '../agent/engine.js';
import { short } from '../agent/tool-parts.js';
import {
  AGENT_CALLS,
  PASSAGE_LIMIT,
  type AgentCalls,
  type AgentPassage,
  type AgentRequestChat,
  type AgentRequestRef,
} from '../shared/agent.js';
import {
  HostMethods,
  MainMethods,
  WorkbenchMethods,
  type HostInitParams,
} from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { currentPlatform } from '../platform/index.js';
import { findFiles } from './files.js';
import { PaperReader } from './paper.js';
import { readWholePaper, type HostSetup } from './setup.js';
import type { ApiServices } from './vscode/index.js';
import { showMessage } from './vscode/notifications.js';
import { hostLog } from './vscode/runtime.js';
import { ConfigurationTarget, Uri } from './vscode/types.js';

/** What the system's dialogs offer for the file that takes instructions to another computer. */
const MEMORY_FILES = { 'Agent instructions': ['json'] };

/** As much of a passage as the person is shown, beside what they ask about it. */
const PASSAGE_WORDS = 300;

/** How long a question about words that are being saved waits for them; most saves take far less. */
const SAVED_WITHIN_MS = 1000;

const TRY_AGAIN = 'Try Again';
const NOT_SENT = 'Nothing was sent: what you wrote stays under Next to send.';

/** The person's settings, by what the service calls them. */
const SETTINGS: Record<keyof AgentSettings, string> = {
  sendTo: 'palimtex.agentLaunch',
  rounds: 'palimtex.app.agentRounds',
  model: 'palimtex.app.agentModel',
  helper: 'palimtex.app.agentHelperModel',
};

export function setUpAgent(
  init: HostInitParams,
  workbench: RpcEndpoint,
  main: RpcEndpoint,
  s: ApiServices & Pick<HostSetup, 'savingByItself'>,
  loadEngine: () => Promise<AgentEngine> = () => loadPi(init, main),
): AgentService | undefined {
  const folder = init.folders[0]?.path;
  if (!folder) return undefined;
  // The extension asks the person, as it does before a first comment.
  const setUp = async (root: string) =>
    (await s.commands.execute<boolean>('palimtex.setUpProject', root)) === true;
  const personName = () => {
    const name = s.configuration.value('palimtex.authorName');
    return (typeof name === 'string' && name.trim()) || os.userInfo().username;
  };
  /**
   * A passage with whether its file has unsaved changes now. Where saving by itself is on, the
   * click on Ask or on Send saves them: that is waited for, so that it is not said of a file that
   * is saved a moment later.
   */
  const passageNow = async (passage: AgentPassage): Promise<AgentPassage> => {
    const now = { ...passage };
    delete now.unsaved;
    const doc = now.file && s.documents.get(Uri.file(path.join(service.root, now.file)));
    if (!doc) return now;
    const saved = s.savingByItself.save(doc);
    await watched(saved, SAVED_WITHIN_MS, () => new Error('Still being saved')).catch(() => false);
    return doc.isDirty ? { ...now, unsaved: true } : now;
  };
  const service = new AgentService({
    folder,
    dataDir: agentDataDir(init.workspaceStoragePath),
    instructionsFile: path.join(init.userDataPath, 'agent', 'instructions.md'),
    loadEngine,
    setUp,
    createTools(root, onNotesChanged, messagePicture) {
      const paper = new PaperReader(root);
      return createPaperTools({
        root,
        setUp: () => setUp(root),
        // The CLI runs on the app's own Node, in a process of its own.
        cli: {
          execPath: process.execPath,
          script: init.cliPath,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        },
        readPaper: () => readWholePaper(paper),
        findFiles: () => findFiles(root, Infinity),
        readPicture: (absFile) =>
          main.request<ToolPicture | undefined>(MainMethods.picture, { path: absFile }),
        messagePicture,
        onNotesChanged,
        commands: {
          env: process.env,
          personName,
          onSaved(listener) {
            const saves = s.documents.onDidSave.event((doc) => listener(doc.uri.fsPath));
            return () => saves.dispose();
          },
        },
      });
    },
    readSettings: () => ({
      sendTo: s.configuration.value(SETTINGS.sendTo) === 'app' ? 'chat' : 'terminal',
      rounds: s.configuration.value(SETTINGS.rounds) === 'new' ? 'new' : 'continue',
      model: s.configuration.value(SETTINGS.model) as string | undefined,
      helper: s.configuration.value(SETTINGS.helper) as string | undefined,
    }),
    writeSetting: (key, value) =>
      s.configuration.update(
        SETTINGS[key],
        value === 'chat' ? 'app' : value,
        ConfigurationTarget.Global,
      ),
    openPage: (url) => void main.request(MainMethods.openExternal, { url }),
    passageNow,
    showItem: (root, id) => s.commands.execute<boolean>('palimtex.showReviewItem', root, id),
    sendToTerminal: (root, { id, items }) =>
      s.commands.execute('palimtex.launchAgent', root, id, items),
    askWhereToSave: (name) =>
      main.request<string | undefined>(MainMethods.saveDialog, { name, filters: MEMORY_FILES }),
    skills: {
      folder: path.join(init.userDataPath, 'agent', 'skills'),
      settingsFile: path.join(init.userDataPath, 'agent', 'skills.json'),
      home: os.homedir(),
      fetch,
    },
    async askWhichFolder() {
      const places = await main.request<string[] | undefined>(MainMethods.openDialog, {
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        title: 'Choose the folder of a skill',
        openLabel: 'Install',
      });
      return places?.[0];
    },
    async askWhichToOpen() {
      const places = await main.request<string[] | undefined>(MainMethods.openDialog, {
        canSelectFiles: true,
        canSelectFolders: false,
        canSelectMany: false,
        filters: MEMORY_FILES,
      });
      return places?.[0];
    },
    signInStoreHint: currentPlatform().signInStoreHint,
    personName,
    tellState: (state) => workbench.notify(WorkbenchMethods.agentState, state),
    tellItem: (conversation, item) =>
      workbench.notify(WorkbenchMethods.agentItem, { conversation, item }),
    tellMemory: () => workbench.notify(WorkbenchMethods.agentMemory, {}),
    log: hostLog,
  });

  // The Settings page's Agent section, or the person's settings file.
  s.configuration.onDidChange.event((event) => {
    if ([SETTINGS.sendTo, SETTINGS.rounds].some((key) => event.affectsConfiguration(key))) {
      void service.settingsChanged();
    }
  });
  workbench.handle(HostMethods.agentCall, (p: { call: keyof AgentCalls; args: unknown[] }) => {
    if (!AGENT_CALLS.includes(p.call)) throw new Error(`The agent has no ${String(p.call)}.`);
    return (service[p.call] as (...args: unknown[]) => unknown).apply(service, p.args);
  });
  // Send to Agent (the extension's `agentLaunch: app`): taken when it is about this paper.
  s.commands.registerBuiltin('palimtex.app.sendToAgent', (given) => {
    const p = given as {
      projectRoot: string;
      requestId: string;
      itemCount: number;
      chat?: AgentRequestChat;
    };
    if (path.resolve(p.projectRoot) !== path.resolve(service.root)) return false;
    const request: AgentRequestRef = { id: p.requestId, items: p.itemCount };
    service.sendRequest(request, p.chat);
    void s.commands.execute('palimtex.app.showAgent', true);
    return true;
  });
  // Asked before a send is recorded: with nobody to take it, the person is told (KF D106).
  s.commands.registerBuiltin('palimtex.app.agentReady', async (given) => {
    const { projectRoot } = given as { projectRoot: string };
    if (path.resolve(projectRoot) !== path.resolve(service.root)) return true;
    for (;;) {
      const missing = await service.missing();
      if (!missing) return true;
      const again = missing.why === 'locked' || missing.why === 'failed' ? [TRY_AGAIN] : [];
      const open = missing.why === 'signedOut' ? 'Set Up an Agent' : 'Open the Agent Tab';
      const detail = [NOT_SENT, missing.how].filter(Boolean).join('\n\n');
      const buttons = [{ modal: true, detail }, ...again, open];
      const pressed = await showMessage('warning', missing.text, buttons);
      if (pressed === TRY_AGAIN) continue;
      if (pressed === open) void s.commands.execute('palimtex.app.agentAccounts');
      return false;
    }
  });
  // Ask on a selection (the extension's views): attached to what the person writes next. Nothing
  // is sent yet, and nothing recorded.
  s.commands.registerBuiltin('palimtex.app.askAbout', async (given) => {
    const {
      projectRoot,
      passage,
      question,
      pictures = [],
    } = given as {
      projectRoot: string;
      passage: AgentPassage;
      question?: string;
      pictures?: readonly NewPicture[];
    };
    const attached = await passageNow(attachedPassage(service.root, projectRoot, passage));
    // Those added beside the words, kept here as one added in the message box is.
    const added = pictures.flatMap(({ data, name }) => {
      const kept = service.addPicture(Buffer.from(data).toString('base64'), name);
      return 'picture' in kept ? [kept.picture] : [];
    });
    return s.commands.execute(
      'palimtex.app.attachPassage',
      attached,
      question,
      ...(added.length > 0 ? [added] : []),
    );
  });
  // Comments taken back in Review: what still waits of them here is not sent.
  s.commands.registerBuiltin('palimtex.app.takenBack', (given) => {
    const p = given as { projectRoot: string; requests: AgentRequestRef[] };
    if (path.resolve(p.projectRoot) === path.resolve(service.root)) service.takenBack(p.requests);
  });
  return service;
}

/** Its beginning, not cut in the middle of a word where there are spaces between them. */
function withinLimit(text: string): string {
  if (text.length <= PASSAGE_LIMIT) return text;
  const end = text.slice(0, PASSAGE_LIMIT + 1).search(/\s\S{0,40}$/);
  return text.slice(0, end < 0 ? PASSAGE_LIMIT : end);
}

/** A passage as it is attached: no longer than the agent reads at once, its file as its tools name it. */
export function attachedPassage(
  root: string,
  projectRoot: string,
  { file, line, quote, shown, words, ...passage }: AgentPassage,
): AgentPassage {
  const relPath = file && toPosix(path.relative(root, path.join(projectRoot, file)));
  const cut = Math.max(quote.length, shown?.length ?? 0) > PASSAGE_LIMIT;
  return {
    ...passage,
    words: short(words, PASSAGE_WORDS),
    quote: withinLimit(quote),
    ...(shown ? { shown: withinLimit(shown) } : {}),
    ...(relPath && !relPath.startsWith('..') ? { file: relPath, line } : {}),
    ...(cut ? { cut } : {}),
  };
}

async function loadPi(init: HostInitParams, main: RpcEndpoint): Promise<AgentEngine> {
  const { createPiEngine } = (await import(
    pathToFileURL(init.agentEnginePath).href
  )) as typeof import('../agent/pi-engine.js');
  return createPiEngine({
    dataDir: agentDataDir(init.workspaceStoragePath),
    modelsFile: path.join(init.userDataPath, 'agent', 'models.json'),
    credentials: new MainCredentials(main),
    appVersion: init.appVersion,
    deviceId: () => installationId(path.join(init.userDataPath, 'agent', 'device-id')),
  });
}

/** A random id for this installation, for sign-ins that register it by name. */
function installationId(file: string): string {
  try {
    const kept = fs.readFileSync(file, 'utf8').trim();
    if (kept) return kept;
  } catch {
    // the first sign-in here
  }
  const id = randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${id}\n`);
  return id;
}

/** Pi's accounts and keys, kept encrypted by the main process for every window. */
export class MainCredentials implements CredentialStore {
  constructor(private readonly main: RpcEndpoint) {}

  read(id: string): Promise<Credential | undefined> {
    return this.main.request(MainMethods.secretRead, { id });
  }

  async list(): Promise<CredentialInfo[]> {
    const kept = await this.main.request<{ id: string; type: Credential['type'] }[]>(
      MainMethods.secretList,
    );
    return kept.map(({ id, type }) => ({ providerId: id, type }));
  }

  async modify(
    id: string,
    change: (current: Credential | undefined) => Promise<Credential | undefined>,
  ): Promise<Credential | undefined> {
    const current = await this.main.request<Credential | undefined>(MainMethods.secretBegin, {
      id,
    });
    let next: Credential | undefined;
    try {
      next = await change(current);
    } finally {
      await this.main.request(MainMethods.secretEnd, { id, next });
    }
    return next ?? current;
  }

  async delete(id: string): Promise<void> {
    await this.main.request(MainMethods.secretBegin, { id });
    await this.main.request(MainMethods.secretEnd, { id, next: null });
  }
}
