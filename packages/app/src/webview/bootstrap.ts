/**
 * Runs first in every webview page (put in by the main process before the page's own scripts
 * and CSP). Gives the page VS Code's webview API (`acquireVsCodeApi`: postMessage, getState,
 * setState) over postMessage with the workbench, and forwards what VS Code's own webview
 * frame would handle: shortcuts, right-clicks, focus. Host messages reach the page as ordinary
 * `message` events; the workbench's control messages never do. Find (Cmd+F on a webview)
 * searches this page only, with the browser's `window.find`.
 */

import { takeEditKey } from '../shared/edit-keys.js';
import { keepFocusWithin } from './keep-focus.js';

interface ControlMessage {
  __palimtex: true;
  type: 'message' | 'focus' | 'find' | 'findStop';
  data?: unknown;
  text?: string;
  backwards?: boolean;
}

/** Chromium's (non-standard) find-in-frame: selects and scrolls to the next match. */
type FindInFrame = (
  text: string,
  caseSensitive: boolean,
  backwards: boolean,
  wrap: boolean,
  wholeWord: boolean,
  inFrames: boolean,
  showDialog: boolean,
) => boolean;

declare global {
  interface Window {
    __palimtexWebview?: { id: string; state: unknown };
    acquireVsCodeApi?: () => VsCodeApi;
  }
}

interface VsCodeApi {
  postMessage(message: unknown): void;
  getState(): unknown;
  setState<T>(state: T): T;
}

(() => {
  const init = window.__palimtexWebview ?? { id: '', state: null };
  let state: unknown = init.state ?? undefined;
  const toWorkbench = (message: Record<string, unknown>) =>
    window.parent.postMessage({ __palimtexWebview: true, id: init.id, ...message }, '*');

  const api: VsCodeApi = {
    postMessage: (message) => toWorkbench({ type: 'post', message }),
    getState: () => state,
    setState: (value) => {
      state = value;
      toWorkbench({ type: 'state', state: value });
      return value;
    },
  };
  window.acquireVsCodeApi = () => api;
  keepFocusWithin(window);

  // First listener on window: control messages stop here; the host's messages are passed on.
  window.addEventListener(
    'message',
    (event) => {
      const data = event.data as ControlMessage | undefined;
      if (event.source !== window.parent || !data || data.__palimtex !== true) return;
      event.stopImmediatePropagation();
      if (data.type === 'message') {
        window.dispatchEvent(new MessageEvent('message', { data: data.data }));
      } else if (data.type === 'focus') {
        window.focus();
      } else if (data.type === 'find') {
        const find = (window as unknown as { find?: FindInFrame }).find;
        const found = Boolean(
          data.text && find?.(data.text, false, data.backwards ?? false, true, false, false, false),
        );
        toWorkbench({ type: 'findResult', found });
      } else if (data.type === 'findStop') {
        window.getSelection()?.removeAllRanges();
      }
    },
    true,
  );

  // Shortcuts the page did not handle go to the workbench (palette, save, Document View's
  // contributed keybindings, …), as VS Code's webview frame does.
  const platform = /Mac/.test(navigator.platform) ? 'darwin' : 'win32';
  window.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (takeEditKey(event, platform)) return;
    const special = /^F\d+$/.test(event.key) || event.key === 'Escape';
    if (!event.metaKey && !event.ctrlKey && !event.altKey && !special) return;
    toWorkbench({
      type: 'keydown',
      key: event.key,
      code: event.code,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      shiftKey: event.shiftKey,
    });
  });

  // A right-click the page did not handle opens the workbench's menu for this view.
  window.addEventListener('contextmenu', (event) => {
    if (event.defaultPrevented) return;
    event.preventDefault();
    const selection = window.getSelection();
    const target = event.target as HTMLElement | null;
    toWorkbench({
      type: 'contextmenu',
      x: event.clientX,
      y: event.clientY,
      hasSelection: Boolean(selection && !selection.isCollapsed),
      editable: Boolean(
        target?.closest('input, textarea, [contenteditable="true"], [contenteditable=""]'),
      ),
    });
  });

  window.addEventListener('focus', () => toWorkbench({ type: 'focus', focused: true }));
  window.addEventListener('blur', () => toWorkbench({ type: 'focus', focused: false }));
  window.addEventListener('mousedown', () => toWorkbench({ type: 'focus', focused: true }), true);

  // VS Code marks the theme on <body>; some pages read it.
  const media = window.matchMedia('(prefers-color-scheme: dark)');
  const markTheme = () => {
    if (!document.body) return;
    document.body.classList.toggle('vscode-dark', media.matches);
    document.body.classList.toggle('vscode-light', !media.matches);
    document.body.dataset.vscodeThemeKind = media.matches ? 'vscode-dark' : 'vscode-light';
  };
  media.addEventListener('change', markTheme);
  document.addEventListener('DOMContentLoaded', markTheme);

  // The page's scripts (classic and module) have run by DOMContentLoaded: from then on its
  // listeners are in place, so the workbench sends the messages it held back.
  const loaded = () => toWorkbench({ type: 'loaded' });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loaded);
  else loaded();
})();

export {};
