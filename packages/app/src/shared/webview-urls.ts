/**
 * Webview URLs: each webview is its own origin `palimtex-webview://<id>`, its page is
 * `/index.html` and a file it may load is `/__res<file URI path>` (what `asWebviewUri` returns).
 * The main process serves these and checks every file against the webview's resource roots.
 */
import { URI } from 'vscode-uri';

export const WEBVIEW_SCHEME = 'palimtex-webview';
export const APP_SCHEME = 'palimtex-app';
const RESOURCE_PREFIX = '/__res';

export function webviewOrigin(id: string): string {
  return `${WEBVIEW_SCHEME}://${id}`;
}

export function webviewIndexUrl(id: string, revision: number): string {
  return `${webviewOrigin(id)}/index.html?r=${revision}`;
}

/** `asWebviewUri`: a file URI as the URL its webview loads it from. */
export function webviewResourceUri(id: string, file: URI): URI {
  return URI.from({
    scheme: WEBVIEW_SCHEME,
    authority: id,
    path: `${RESOURCE_PREFIX}${file.path}`,
  });
}

export type ParsedWebviewUrl =
  { id: string; kind: 'index' } | { id: string; kind: 'resource'; fsPath: string } | undefined;

export function parseWebviewUrl(url: string): ParsedWebviewUrl {
  let uri: URI;
  try {
    uri = URI.parse(url);
  } catch {
    return undefined;
  }
  if (uri.scheme !== WEBVIEW_SCHEME || !uri.authority) return undefined;
  const id = uri.authority.toLowerCase();
  if (uri.path === '/index.html' || uri.path === '/') return { id, kind: 'index' };
  if (!uri.path.startsWith(`${RESOURCE_PREFIX}/`)) return undefined;
  const filePath = uri.path.slice(RESOURCE_PREFIX.length);
  return { id, kind: 'resource', fsPath: URI.from({ scheme: 'file', path: filePath }).fsPath };
}
