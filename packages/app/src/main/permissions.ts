/**
 * What a page of the app may ask the browser for (no Electron, tested). The microphone is for the
 * window's own page alone, never a view's or a frame's, and never the camera; the rest is as
 * Electron has it without a rule.
 */
import { APP_SCHEME } from '../shared/webview-urls.js';

export interface PermissionAsked {
  /** The page that asks. */
  url: string | undefined;
  isMainFrame: boolean;
  /** Of `media`: what is to be recorded. */
  media?: readonly string[];
}

export function mayUse(permission: string, { url, isMainFrame, media = [] }: PermissionAsked) {
  if (permission !== 'media') return permission !== 'deprecated-sync-clipboard-read';
  return (
    isMainFrame &&
    (url ?? '').startsWith(`${APP_SCHEME}://workbench/`) &&
    media.length > 0 &&
    media.every((kind) => kind === 'audio')
  );
}
