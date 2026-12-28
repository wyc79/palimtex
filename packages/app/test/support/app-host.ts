/**
 * The app's extension host without Electron: the API layer and its workbench handlers set up
 * as the host sets them up, with a fake workbench and main process on the other end that
 * record what they are told and answer as a person would (the first button of a dialog).
 * Built when imported, so `vi.mock('vscode', …)` can hand the extension this `api`.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerWorkbenchHandlers, setUpHost } from '../../src/host/setup.js';
import {
  MainMethods,
  WorkbenchMethods,
  type HostInitParams,
  type MessageParams,
  type OpenTextParams,
} from '../../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair } from '../../src/shared/rpc.js';

const REPO = fileURLToPath(new URL('../../../../', import.meta.url));

export const root = fs.mkdtempSync(path.join(os.tmpdir(), 'palimtex-app-host-'));
export const folder = path.join(root, 'paper');
fs.cpSync(path.join(REPO, 'tests', 'fixtures', 'basic-paper'), folder, { recursive: true });

export const init: HostInitParams = {
  folders: [{ name: 'paper', path: folder }],
  extensionPath: path.join(REPO, 'packages', 'extension'),
  userDataPath: path.join(root, 'app-data'),
  workspaceStoragePath: path.join(root, 'app-data', 'workspaceStorage', 'paper'),
  cliPath: path.join(REPO, 'packages', 'cli', 'dist', 'index.js'),
  agentEnginePath: path.join(REPO, 'packages', 'app', 'dist', 'agent', 'pi-engine.mjs'),
  appVersion: '0.0.0-test',
  idPrefix: 't1x',
  settingDefaults: { 'palimtex.agentLaunch': 'terminal' },
};

/** Everything the host told the workbench, in order. */
export const notes: { method: string; params: Record<string, unknown> }[] = [];
export const dialogs: MessageParams[] = [];
/** What the person presses in the next ones (undefined cancels); the first button otherwise. */
export const dialogAnswers: (() => number | undefined)[] = [];
export const messages: MessageParams[] = [];
/** The buttons pressed on the next ones, in order; none is pressed otherwise. */
export const messageAnswers: number[] = [];
/** The system's file dialogs: what each was opened with, and the file the person picks. */
export const fileDialogs: { method: string; params: Record<string, unknown> }[] = [];
export const picked: { file?: string } = {};
/** Text editors the host asked the workbench to show. */
export const openedText: OpenTextParams[] = [];

const [hostSide, workbenchSide] = memoryTransportPair();
const [hostMain, mainSide] = memoryTransportPair();
const workbenchForHost = new RpcEndpoint(hostSide);
/** The fake workbench's end: tests send it the workbench's requests and notifications. */
export const workbench = new RpcEndpoint(workbenchSide);
const main = new RpcEndpoint(mainSide);

main.handle(MainMethods.messageBox, (p: MessageParams) => {
  dialogs.push(p);
  const answer = dialogAnswers.shift();
  return answer ? answer() : 0;
});
main.handle(MainMethods.clipboardWrite, () => undefined);
/** Pages the host asked the main process to open in the browser. */
export const opened: string[] = [];
main.handle(MainMethods.openExternal, (p: { url: string }) => {
  opened.push(p.url);
});
/** Files shown in the system's file manager. */
export const revealed: string[] = [];
main.handle(MainMethods.revealInOs, (p: { path: string }) => {
  revealed.push(p.path);
});
main.handle(MainMethods.saveDialog, (params: Record<string, unknown>) => {
  fileDialogs.push({ method: MainMethods.saveDialog, params });
  return picked.file;
});
main.handle(MainMethods.openDialog, (params: Record<string, unknown>) => {
  fileDialogs.push({ method: MainMethods.openDialog, params });
  return picked.file ? [picked.file] : undefined;
});
workbench.handle(WorkbenchMethods.showMessage, (p: MessageParams) => {
  messages.push(p);
  return messageAnswers.shift();
});
workbench.handle(WorkbenchMethods.openText, (p: OpenTextParams) => {
  openedText.push(p);
  return { editorId: p.editorId };
});
workbench.handle(WorkbenchMethods.executeCommand, (p: { id: string }) => {
  notes.push({ method: WorkbenchMethods.executeCommand, params: p });
  return undefined;
});
const requests = new Set<string>([
  WorkbenchMethods.showMessage,
  WorkbenchMethods.openText,
  WorkbenchMethods.executeCommand,
]);
for (const method of Object.values(WorkbenchMethods)) {
  if (requests.has(method)) continue;
  workbench.on(method, (params: Record<string, unknown>) => notes.push({ method, params }));
}

/** The host's own ends, for what a test sets up beside the extension (the built-in agent). */
export const hostEnds = { workbench: workbenchForHost, main: new RpcEndpoint(hostMain) };
const setup = setUpHost(init, hostEnds.workbench, hostEnds.main);
registerWorkbenchHandlers(workbenchForHost, setup.services);

export const { services, api, manifest, savingByItself } = setup;
// What is typed stays unsaved unless a test turns this on, whatever the time.
savingByItself.set({ on: false, minutes: 1 });

/** Wait until a recorded notification matches. */
export async function waitForNote(
  method: string,
  match: (params: Record<string, unknown>) => boolean = () => true,
  timeoutMs = 20_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = notes.find((note) => note.method === method && match(note.params));
    if (found) return found.params;
    if (Date.now() > deadline) {
      throw new Error(
        `No ${method} within ${timeoutMs} ms; saw ${notes.map((n) => n.method).join(', ')}`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
