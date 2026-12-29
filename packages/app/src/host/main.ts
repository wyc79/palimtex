/**
 * The extension host: an Electron utility process per window. It builds the `vscode` module
 * (./vscode), makes `require('vscode')` return it, loads the extension's own bundle
 * (`<extension>/dist/extension.cjs`, unchanged from the VSIX) and activates it, then answers
 * the workbench's requests over the MessagePort the main process handed it.
 */
import { stat } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import {
  HostControlMethods,
  HostMethods,
  WorkbenchMethods,
  type HostInitParams,
  type HostReadyParams,
} from '../shared/protocol.js';
import { RpcEndpoint, type RpcMessage, type RpcTransport } from '../shared/rpc.js';
import { setUpAgent } from './agent.js';
import { HostDictation } from './dictation.js';
import {
  type ExtensionContextShape,
  createExtensionContext,
  disposeExtension,
  prepareLegacyHistoryOnOpen,
  provideVscodeModule,
  registerWorkbenchHandlers,
  setUpHost,
  showLegacyConversionNoticeOnce,
  watchFolder,
} from './setup.js';
import { hostLog } from './vscode/runtime.js';

// The threads for files start with their first use, as many as window.ts says; the terminals and
// commands started from here keep their own number.
stat(process.cwd(), () => undefined);
delete process.env.UV_THREADPOOL_SIZE;

function portTransport(port: Electron.MessagePortMain): RpcTransport {
  return {
    send: (message) => port.postMessage(message),
    onMessage: (listener) => {
      port.on('message', (event) => listener(event.data as RpcMessage));
      port.start();
    },
  };
}

function parentTransport(): RpcTransport {
  const listeners: ((message: RpcMessage) => void)[] = [];
  process.parentPort.on('message', (event) => {
    const data = event.data as RpcMessage | { type: 'init' };
    if ('k' in data) for (const listener of listeners) listener(data);
  });
  return {
    send: (message) => process.parentPort.postMessage(message),
    onMessage: (listener) => listeners.push(listener),
  };
}

async function start(init: HostInitParams, port: Electron.MessagePortMain): Promise<void> {
  const workbench = new RpcEndpoint(portTransport(port));
  const main = new RpcEndpoint(parentTransport());
  const { services, api, contributions, manifest, savingByItself } = setUpHost(
    init,
    workbench,
    main,
  );
  const folder = init.folders[0]?.path;
  provideVscodeModule(api);
  let context: ExtensionContextShape | undefined;
  registerWorkbenchHandlers(workbench, services);
  main.handle(HostControlMethods.finish, async () => {
    await services.documents.finish();
    await context?.workspaceState.finish();
    await context?.globalState.finish();
  });
  main.on(HostControlMethods.inFront, (p: { inFront: boolean }) => services.inFront.set(p.inFront));
  new HostDictation(services, init, workbench, main);
  const agent = setUpAgent(init, workbench, main, { ...services, savingByItself });
  process.on('exit', () => agent?.dispose());
  // A closing window ends this process with a signal, which Node alone takes without `exit`.
  process.on('SIGTERM', () => process.exit());

  // Activate once the workbench is listening, so the first messages reach it.
  let activation: Promise<void> | undefined;
  const activate = () => {
    activation ??= (async () => {
      const created = createExtensionContext(init, manifest);
      context = created;
      const extension = createRequire(path.join(init.extensionPath, 'package.json'))(
        path.join(init.extensionPath, 'dist', 'extension.cjs'),
      ) as { activate(context: unknown): unknown; deactivate?(): unknown };
      await extension.activate(created);
      process.on('exit', () => disposeExtension(created, extension, services));
    })();
    return activation;
  };

  workbench.handle(HostMethods.ready, async (): Promise<HostReadyParams> => {
    const legacyNotice = folder ? prepareLegacyHistoryOnOpen(folder) : undefined;
    try {
      await activate();
    } catch (error) {
      hostLog(
        `activation failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
      );
      workbench.notify(WorkbenchMethods.hostLog, {
        level: 'error',
        message: `PalimTeX could not start: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
    if (folder && legacyNotice)
      void showLegacyConversionNoticeOnce(folder, workbench, legacyNotice);
    return {
      contributions,
      commands: services.commands.list(),
      folders: init.folders,
      platform: process.platform,
    };
  });

  if (folder) watchFolder(folder, workbench);
}

process.parentPort.once('message', (event) => {
  const data = event.data as { type: string; init: HostInitParams };
  const port = event.ports[0];
  if (data.type !== 'init' || !port) {
    hostLog('started without an init message and port');
    return;
  }
  start(data.init, port).catch((error: unknown) => {
    hostLog(
      `start failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
    );
  });
});

process.on('uncaughtException', (error) => hostLog(`uncaught: ${error.stack ?? error.message}`));
process.on('unhandledRejection', (reason) => hostLog(`unhandled rejection: ${String(reason)}`));
