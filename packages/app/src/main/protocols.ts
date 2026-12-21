/**
 * The app's two URL schemes. `palimtex-app://workbench/` serves the workbench page from the
 * app's build. `palimtex-webview://<id>/` serves each webview: its page (the extension's HTML
 * with the bootstrap and theme put in first) and the files it may load, only from its resource
 * roots, as VS Code's `localResourceRoots` promise.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { protocol } from 'electron';
import { APP_SCHEME, WEBVIEW_SCHEME, parseWebviewUrl } from '../shared/webview-urls.js';

export function registerSchemes(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: APP_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
    {
      scheme: WEBVIEW_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        corsEnabled: true,
        stream: true,
      },
    },
  ]);
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.cjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.eps': 'application/postscript',
  '.txt': 'text/plain; charset=utf-8',
};

export function mimeType(file: string): string {
  return MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/** Whether `target` is `root` or inside it (no `..` escape), case-insensitively on Windows. */
export function isInsideRoot(root: string, target: string, platform: NodeJS.Platform): boolean {
  const impl = platform === 'win32' ? path.win32 : path.posix;
  const fold = (p: string) => (platform === 'win32' ? p.toLowerCase() : p);
  const relative = impl.relative(fold(impl.resolve(root)), fold(impl.resolve(target)));
  return relative === '' || (!relative.startsWith('..') && !impl.isAbsolute(relative));
}

/** Put the bootstrap first in `<head>`: before the page's CSP, so it runs whatever the CSP says. */
export function injectIntoHead(html: string, injected: string): string {
  const head = /<head[^>]*>/i.exec(html);
  if (head)
    return (
      html.slice(0, head.index + head[0].length) +
      injected +
      html.slice(head.index + head[0].length)
    );
  const doctype = /<!doctype[^>]*>/i.exec(html);
  const at = doctype ? doctype.index + doctype[0].length : 0;
  return `${html.slice(0, at)}<head>${injected}</head>${html.slice(at)}`;
}

interface WebviewContent {
  html: string;
  roots: string[];
  state: unknown;
}

/** Each webview's page and roots, set by the workbench before it loads the page. */
export class WebviewContentRegistry {
  private readonly contents = new Map<string, WebviewContent>();

  set(id: string, content: WebviewContent): void {
    this.contents.set(id.toLowerCase(), content);
  }

  delete(id: string): void {
    this.contents.delete(id.toLowerCase());
  }

  get(id: string): WebviewContent | undefined {
    return this.contents.get(id.toLowerCase());
  }
}

const text = (body: string, status = 200, type = 'text/plain; charset=utf-8') =>
  new Response(body, { status, headers: { 'content-type': type } });

export function handleSchemes(options: {
  workbenchDir: string;
  webviewAssetsDir: string;
  contents: WebviewContentRegistry;
  platform: NodeJS.Platform;
}): void {
  const bootstrap = () =>
    fs.readFileSync(path.join(options.webviewAssetsDir, 'bootstrap.js'), 'utf8');
  const theme = () => fs.readFileSync(path.join(options.webviewAssetsDir, 'theme.css'), 'utf8');

  protocol.handle(APP_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (url.host !== 'workbench') return text('Not found', 404);
    const relative = decodeURIComponent(url.pathname).replace(/^\/+/, '') || 'index.html';
    const file = path.join(options.workbenchDir, relative);
    if (!isInsideRoot(options.workbenchDir, file, options.platform)) return text('Forbidden', 403);
    try {
      const body = await fs.promises.readFile(file);
      // Never a cached copy: after a rebuild or an update the page must load its new files.
      return new Response(body, {
        headers: { 'content-type': mimeType(file), 'cache-control': 'no-cache' },
      });
    } catch {
      return text('Not found', 404);
    }
  });

  protocol.handle(WEBVIEW_SCHEME, async (request) => {
    const parsed = parseWebviewUrl(request.url);
    if (!parsed) return text('Not found', 404);
    const content = options.contents.get(parsed.id);
    if (!content) return text('This view has closed.', 404);
    if (parsed.kind === 'index') {
      const injected =
        `<style id="palimtex-theme">${theme()}</style>` +
        `<script>window.__palimtexWebview=${JSON.stringify({ id: parsed.id, state: content.state ?? null }).replace(/</g, '\\u003c')};</script>` +
        `<script>${bootstrap()}</script>`;
      return text(injectIntoHead(content.html, injected), 200, 'text/html; charset=utf-8');
    }
    const allowed = content.roots.some((root) =>
      isInsideRoot(root, parsed.fsPath, options.platform),
    );
    if (!allowed) return text('This file is outside the view’s folders.', 403);
    try {
      const body = await fs.promises.readFile(parsed.fsPath);
      return new Response(body, {
        headers: { 'content-type': mimeType(parsed.fsPath), 'cache-control': 'no-cache' },
      });
    } catch {
      return text('Not found', 404);
    }
  });
}
