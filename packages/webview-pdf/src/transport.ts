export interface HostTransport<TIncoming, TOutgoing> {
  postMessage(message: TOutgoing): void;
  onMessage(listener: (message: TIncoming) => void): () => void;
}

interface VsCodeApiLike<TOutgoing> {
  postMessage(message: TOutgoing): void;
}

declare function acquireVsCodeApi<TOutgoing = unknown>(): VsCodeApiLike<TOutgoing>;

/**
 * Thin host-agnostic message transport supporting VS Code webviews and browser tests.
 */
export function createHostTransport<TIncoming, TOutgoing>(): HostTransport<TIncoming, TOutgoing> {
  const vscode = typeof acquireVsCodeApi === 'function' ? acquireVsCodeApi<TOutgoing>() : undefined;
  return {
    postMessage(message: TOutgoing): void {
      if (vscode) {
        vscode.postMessage(message);
      } else if (typeof window !== 'undefined' && window.parent && window.parent !== window) {
        window.parent.postMessage(message, '*');
      }
    },
    onMessage(listener: (message: TIncoming) => void): () => void {
      if (typeof window === 'undefined') {
        return () => {};
      }
      const handler = (event: MessageEvent) => {
        if (event.data && typeof event.data === 'object') {
          listener(event.data as TIncoming);
        }
      };
      window.addEventListener('message', handler);
      return () => window.removeEventListener('message', handler);
    },
  };
}
