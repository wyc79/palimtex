/**
 * The review sidebar on one project, driven as its webview would, for tests that use the
 * recording vscode fake (vscode-pdf-host.ts must be the mocked vscode module). Since D5 and D6
 * the sidebar holds the lists PDF View and Document View had, so their actions are sent here.
 */
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { EventActor } from '@palimtex/core';
import { PalimtexSidebarProvider, type SidebarHostCallbacks } from '../../src/sidebar-provider.js';
import type {
  SidebarHostToWebviewMessage,
  SidebarWebviewToHostMessage,
} from '../../src/sidebar/protocol.js';

export interface RecordingSidebar {
  posted: SidebarHostToWebviewMessage[];
  send(msg: SidebarWebviewToHostMessage): Promise<void>;
  provider: PalimtexSidebarProvider;
  /** How many times the host showed the sidebar (`show`). */
  shows: () => number;
  /** The webview's page: what it may load (`options`) and its HTML. */
  page: () => Pick<vscode.Webview, 'options' | 'html'>;
}

/** `callbacks`: host callbacks to use instead of the do-nothing ones (`documentInFront`, …). */
export function openSidebar(
  projectRoot: string,
  author: EventActor,
  callbacks: Partial<SidebarHostCallbacks> = {},
): RecordingSidebar {
  const provider = new PalimtexSidebarProvider(
    { extensionUri: vscode.Uri.file(path.join(projectRoot, 'ext')) } as vscode.ExtensionContext,
    {
      resolveProjectRoot: () => projectRoot,
      ensureInitialized: async () => true,
      resolveAuthor: () => author,
      onStateMutated() {},
      openPdfView: async () => undefined,
      importPdfAnnotations: async () => undefined,
      revealInDocumentView: async () => undefined,
      revealInPdfView: async () => undefined,
      jumpToSourceOffset: async () => undefined,
      locateComment: async () => undefined,
      ...callbacks,
    },
  );
  let shows = 0;
  const posted: SidebarHostToWebviewMessage[] = [];
  let handler: ((msg: SidebarWebviewToHostMessage) => Promise<void>) | undefined;
  const webview = {
    options: {},
    html: '',
    cspSource: 'test-source',
    asWebviewUri: (uri: vscode.Uri) => uri,
    onDidReceiveMessage: (fn: typeof handler) => {
      handler = fn;
      return { dispose() {} };
    },
    postMessage: async (msg: SidebarHostToWebviewMessage) => {
      posted.push(msg);
      return true;
    },
  };
  provider.resolveWebviewView({
    webview,
    onDidChangeVisibility: () => ({ dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
    show: () => {
      shows += 1;
    },
  } as unknown as vscode.WebviewView);
  return {
    posted,
    send: async (msg) => handler?.(msg),
    provider,
    shows: () => shows,
    page: () => webview,
  };
}
