/**
 * A window's host on a folder, without Electron and the extension: its documents, saving and paper
 * as the page has them over the connection (`windowHost`). For the extension too, see app-host.ts.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerWorkbenchHandlers, setUpHost } from '../../src/host/setup.js';
import { RpcEndpoint, memoryTransportPair, type RpcTransport } from '../../src/shared/rpc.js';

const EXTENSION = fileURLToPath(new URL('../../../extension', import.meta.url));

/** The host at its end of a connection; the page has the other. */
export function windowHost(folder: string, transport: RpcTransport) {
  const host = new RpcEndpoint(transport);
  const { services } = setUpHost(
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
    new RpcEndpoint(memoryTransportPair()[0]),
  );
  registerWorkbenchHandlers(host, services);
  return {
    documents: services.documents,
    dispose() {
      services.documents.dispose();
      services.configuration.dispose();
    },
  };
}
