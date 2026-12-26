/**
 * Webview frames: one sandboxed iframe per webview, on its own origin. Messages from the host
 * wait until the page's scripts have run; the page's messages, saved state, shortcuts,
 * right-clicks and focus come back here through the bootstrap.
 */
import type { KeyPress } from '../shared/keybindings.js';
import {
  HostMethods,
  type WebviewCreateParams,
  type WebviewHtmlParams,
  type WebviewOptionsDto,
} from '../shared/protocol.js';
import type { RpcEndpoint } from '../shared/rpc.js';
import { webviewIndexUrl, webviewOrigin } from '../shared/webview-urls.js';
import { native } from './bridge.js';
import { h } from './dom.js';

export interface WebviewFrame {
  id: string;
  viewType: string;
  title: string;
  params: WebviewCreateParams;
  element: HTMLDivElement;
  iframe: HTMLIFrameElement;
  options: WebviewOptionsDto;
  state: unknown;
  loaded: boolean;
  queue: unknown[];
  revision: number;
  /** The element the frame is drawn over (a tab's pane or the Review view's body). */
  placeholder: HTMLElement | undefined;
  visible: boolean;
}

export interface WebviewEvents {
  keydown(frame: WebviewFrame, press: KeyPress): void;
  contextmenu(
    frame: WebviewFrame,
    info: { x: number; y: number; hasSelection: boolean; editable: boolean },
  ): void;
  focus(frame: WebviewFrame): void;
  /** The person clicked in it, came to it or left it. */
  movedOn(): void;
}

interface FromFrame {
  __palimtexWebview: true;
  id: string;
  type: 'post' | 'state' | 'loaded' | 'keydown' | 'contextmenu' | 'focus' | 'findResult';
  found?: boolean;
  message?: unknown;
  state?: unknown;
  focused?: boolean;
  x?: number;
  y?: number;
  hasSelection?: boolean;
  editable?: boolean;
  key?: string;
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
}

export class WebviewFrames {
  private readonly frames = new Map<string, WebviewFrame>();
  private readonly resizes = new ResizeObserver(() => this.scheduleLayout());
  private layoutPending = false;
  private readonly finds = new Map<string, (found: boolean) => void>();
  host: RpcEndpoint | undefined;

  constructor(
    private readonly layer: HTMLElement,
    private readonly events: WebviewEvents,
  ) {
    window.addEventListener('message', (event) => this.fromFrame(event));
  }

  all(): WebviewFrame[] {
    return [...this.frames.values()];
  }

  get(id: string): WebviewFrame | undefined {
    return this.frames.get(id);
  }

  create(params: WebviewCreateParams): WebviewFrame {
    const iframe = h('iframe', {
      class: 'webview-frame',
      title: params.title || params.viewType,
      allow: 'clipboard-read; clipboard-write; cross-origin-isolated',
    });
    iframe.setAttribute('sandbox', this.sandboxFor(params.options));
    const element = h('div', { class: 'webview-host', dataset: { webview: params.id } }, iframe);
    const frame: WebviewFrame = {
      id: params.id,
      viewType: params.viewType,
      title: params.title,
      params,
      element,
      iframe,
      options: params.options,
      state: undefined,
      loaded: false,
      queue: [],
      revision: 0,
      placeholder: undefined,
      visible: false,
    };
    this.frames.set(params.id, frame);
    this.layer.append(element);
    return frame;
  }

  /** Draw a frame over `placeholder` while `visible`; hidden frames keep their page. */
  place(id: string, placeholder: HTMLElement | undefined, visible: boolean): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    if (frame.placeholder !== placeholder) {
      if (frame.placeholder) this.resizes.unobserve(frame.placeholder);
      frame.placeholder = placeholder;
      if (placeholder) this.resizes.observe(placeholder);
    }
    frame.visible = visible;
    this.scheduleLayout();
  }

  scheduleLayout(): void {
    if (this.layoutPending) return;
    this.layoutPending = true;
    requestAnimationFrame(() => {
      this.layoutPending = false;
      this.layout();
    });
  }

  private layout(): void {
    const origin = this.layer.getBoundingClientRect();
    for (const frame of this.frames.values()) {
      const target = frame.placeholder;
      const rect = target?.isConnected ? target.getBoundingClientRect() : undefined;
      const measured = rect !== undefined && rect.width > 0 && rect.height > 0;
      frame.element.classList.toggle('hidden', !frame.visible || !measured);
      // A hidden frame keeps the size it will have, so its page is laid out when it shows.
      if (!measured) continue;
      Object.assign(frame.element.style, {
        left: `${rect.left - origin.left}px`,
        top: `${rect.top - origin.top}px`,
        width: `${rect.width}px`,
        height: `${rect.height}px`,
      });
    }
  }

  private sandboxFor(options: WebviewOptionsDto): string {
    // Same origin is the webview's own origin (its scheme host), never the workbench's.
    return [
      'allow-same-origin',
      'allow-forms',
      'allow-downloads',
      'allow-pointer-lock',
      options.enableScripts ? 'allow-scripts' : '',
    ]
      .filter(Boolean)
      .join(' ');
  }

  async setHtml(params: WebviewHtmlParams): Promise<void> {
    const frame = this.frames.get(params.id);
    if (!frame) return;
    const revision = ++frame.revision;
    frame.loaded = false;
    await native.setWebviewContent(params.id, params.html, params.roots, frame.state ?? null);
    if (frame.revision !== revision) return; // a newer page was set meanwhile
    frame.iframe.src = webviewIndexUrl(params.id, revision);
  }

  setOptions(id: string, options: WebviewOptionsDto): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    frame.options = options;
    frame.iframe.setAttribute('sandbox', this.sandboxFor(options));
  }

  post(id: string, message: unknown): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    if (!frame.loaded) {
      frame.queue.push(message);
      return;
    }
    frame.iframe.contentWindow?.postMessage(
      { __palimtex: true, type: 'message', data: message },
      webviewOrigin(id),
    );
  }

  focus(id: string): void {
    const frame = this.frames.get(id);
    if (!frame?.iframe.contentWindow) return;
    frame.iframe.focus();
    frame.iframe.contentWindow.postMessage({ __palimtex: true, type: 'focus' }, webviewOrigin(id));
  }

  /** Find text in one webview's page; resolves with whether it found a match. */
  find(id: string, text: string, backwards: boolean): Promise<boolean> {
    const frame = this.frames.get(id);
    if (!frame?.iframe.contentWindow) return Promise.resolve(false);
    this.finds.get(id)?.(false);
    return new Promise((resolve) => {
      this.finds.set(id, resolve);
      frame.iframe.contentWindow!.postMessage(
        { __palimtex: true, type: 'find', text, backwards },
        webviewOrigin(id),
      );
    });
  }

  stopFind(id: string): void {
    this.frames
      .get(id)
      ?.iframe.contentWindow?.postMessage(
        { __palimtex: true, type: 'findStop' },
        webviewOrigin(id),
      );
  }

  dispose(id: string): void {
    const frame = this.frames.get(id);
    if (!frame) return;
    this.frames.delete(id);
    if (frame.placeholder) this.resizes.unobserve(frame.placeholder);
    frame.element.remove();
    void native.releaseWebview(id);
  }

  private fromFrame(event: MessageEvent): void {
    const data = event.data as FromFrame | undefined;
    if (!data || data.__palimtexWebview !== true) return;
    const frame = this.frames.get(data.id);
    // Accept a frame's messages only from that frame's own window.
    if (!frame || event.source !== frame.iframe.contentWindow) return;
    switch (data.type) {
      case 'post':
        this.host?.notify(HostMethods.webviewMessage, { id: frame.id, message: data.message });
        break;
      case 'state':
        frame.state = data.state;
        break;
      case 'loaded': {
        frame.loaded = true;
        const queued = frame.queue.splice(0);
        for (const message of queued) this.post(frame.id, message);
        break;
      }
      case 'keydown':
        this.events.keydown(frame, {
          key: data.key ?? '',
          code: data.code ?? '',
          metaKey: data.metaKey ?? false,
          ctrlKey: data.ctrlKey ?? false,
          altKey: data.altKey ?? false,
          shiftKey: data.shiftKey ?? false,
        });
        break;
      case 'contextmenu': {
        const rect = frame.iframe.getBoundingClientRect();
        this.events.contextmenu(frame, {
          x: rect.left + (data.x ?? 0),
          y: rect.top + (data.y ?? 0),
          hasSelection: data.hasSelection ?? false,
          editable: data.editable ?? false,
        });
        break;
      }
      case 'focus':
        if (data.focused) this.events.focus(frame);
        this.events.movedOn();
        break;
      case 'findResult': {
        const resolve = this.finds.get(frame.id);
        this.finds.delete(frame.id);
        resolve?.(data.found ?? false);
        break;
      }
    }
  }
}
