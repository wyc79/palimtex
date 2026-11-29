import type { HostToWebviewMessage, WebviewToHostMessage } from './protocol.js';

interface VsCodeWebviewApi {
  postMessage(message: WebviewToHostMessage): void;
}

declare function acquireVsCodeApi(): VsCodeWebviewApi;

export function mountDocumentWebview(container: HTMLElement): void {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi() : null;
  container.innerHTML = '<div id="palimtex-doc-root">Loading PalimTeX Document View...</div>';

  window.addEventListener('message', (event: MessageEvent<HostToWebviewMessage>) => {
    const msg = event.data;
    if (msg?.type === 'document.load') {
      const root = document.getElementById('palimtex-doc-root');
      if (root) {
        root.textContent = `${msg.relPath} (${msg.mode})`;
      }
    }
  });

  vscode?.postMessage({ type: 'ready' });
}

if (typeof document !== 'undefined') {
  const mountPoint = document.getElementById('app') ?? document.body;
  if (mountPoint) {
    mountDocumentWebview(mountPoint);
  }
}
