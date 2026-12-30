/**
 * A window's host on a folder, without Electron and the extension: its documents, settings, saving
 * and paper as the page has them over the connection (`windowHost`), and what the main process tells
 * it over another. For the extension too, see app-host.ts.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerWorkbenchHandlers, setUpHost } from '../../src/host/setup.js';
import { HostControlMethods } from '../../src/shared/protocol.js';
import { RpcEndpoint, memoryTransportPair, type RpcTransport } from '../../src/shared/rpc.js';

const EXTENSION = fileURLToPath(new URL('../../../extension', import.meta.url));

/** The host at its end of a connection; the page has the other, and the main process that of `main`, which ends it. */
export function windowHost(
  folder: string,
  transport: RpcTransport,
  main: RpcTransport = memoryTransportPair()[0],
) {
  const host = new RpcEndpoint(transport);
  const mainEnd = new RpcEndpoint(main);
  const { services, savingByItself } = setUpHost(
    {
      folders: [{ name: path.basename(folder), path: folder }],
      extensionPath: EXTENSION,
      userDataPath: path.join(folder, '.data'),
      workspaceStoragePath: path.join(folder, '.data', 'workspace'),
      cliPath: '',
      agentEnginePath: '',
      appVersion: '0',
      idPrefix: 'test',
      settingDefaults: {},
    },
    host,
    mainEnd,
  );
  registerWorkbenchHandlers(host, services);
  // As the host's own start does it (main.ts), which has the extension's records to end too.
  mainEnd.handle(HostControlMethods.finish, () => services.documents.finish());
  // Nothing is saved by itself but when a test says that its time has come.
  savingByItself.later = () => () => undefined;
  return {
    documents: services.documents,
    configuration: services.configuration,
    webviews: services.webviews,
    savingByItself,
    dispose() {
      services.documents.dispose();
      services.configuration.dispose();
    },
  };
}
