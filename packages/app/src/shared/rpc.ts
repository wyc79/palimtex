/**
 * Requests, replies and notifications over one ordered message channel (a MessagePort, Electron's
 * utility-process port, or an in-memory pair in tests). Messages arrive in the order they were
 * sent, so a notification sent before a reply is handled before that reply resolves its request.
 */

export type RpcMessage =
  | { k: 'req'; id: number; m: string; p: unknown }
  | { k: 'res'; id: number; r?: unknown; e?: string }
  | { k: 'ntf'; m: string; p: unknown };

export interface RpcTransport {
  send(message: RpcMessage): void;
  onMessage(listener: (message: RpcMessage) => void): void;
}

export type RpcHandler = (params: never) => unknown;

export class RpcError extends Error {
  constructor(
    message: string,
    readonly method: string,
  ) {
    super(message);
  }
}

export class RpcEndpoint {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly handlers = new Map<string, (params: unknown) => unknown>();
  private readonly listeners = new Map<string, Set<(params: unknown) => void>>();
  private closed = false;
  private closedReason = 'Connection closed';

  constructor(private readonly transport: RpcTransport) {
    transport.onMessage((message) => this.receive(message));
  }

  /** Ask the other end; resolves with its handler's result or rejects with its error. */
  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    if (this.closed)
      return Promise.reject(new RpcError(`${this.closedReason} (${method})`, method));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (value: unknown) => void, reject });
      this.transport.send({ k: 'req', id, m: method, p: params });
    });
  }

  /** Tell the other end something; nothing comes back. */
  notify(method: string, params?: unknown): void {
    if (this.closed) return;
    this.transport.send({ k: 'ntf', m: method, p: params });
  }

  /** Answer requests for `method` (one handler per method). */
  handle<P, R>(method: string, handler: (params: P) => R | Promise<R>): void {
    this.handlers.set(method, handler as (params: unknown) => unknown);
  }

  /** Listen to notifications named `method`; returns a function that stops listening. */
  on<P>(method: string, listener: (params: P) => void): () => void {
    let set = this.listeners.get(method);
    if (!set) {
      set = new Set();
      this.listeners.set(method, set);
    }
    const typed = listener as (params: unknown) => void;
    set.add(typed);
    return () => set.delete(typed);
  }

  /** Fail every request still waiting and refuse new ones (the other end went away). */
  close(reason = 'Connection closed'): void {
    this.closed = true;
    this.closedReason = reason;
    for (const [id, waiting] of this.pending) {
      this.pending.delete(id);
      waiting.reject(new RpcError(`${reason} (${waiting.method})`, waiting.method));
    }
  }

  private receive(message: RpcMessage): void {
    if (message.k === 'res') {
      const waiting = this.pending.get(message.id);
      if (!waiting) return;
      this.pending.delete(message.id);
      if (message.e !== undefined) waiting.reject(new RpcError(message.e, waiting.method));
      else waiting.resolve(message.r);
      return;
    }
    if (message.k === 'ntf') {
      for (const listener of [...(this.listeners.get(message.m) ?? [])]) {
        try {
          listener(message.p);
        } catch (error) {
          console.error(`[rpc] listener for ${message.m} failed`, error);
        }
      }
      return;
    }
    const handler = this.handlers.get(message.m);
    if (!handler) {
      this.transport.send({ k: 'res', id: message.id, e: `No handler for ${message.m}` });
      return;
    }
    let result: unknown;
    try {
      result = handler(message.p);
    } catch (error) {
      this.transport.send({ k: 'res', id: message.id, e: errorText(error) });
      return;
    }
    Promise.resolve(result).then(
      (value) => {
        if (!this.closed) this.transport.send({ k: 'res', id: message.id, r: value });
      },
      (error: unknown) => {
        if (!this.closed) this.transport.send({ k: 'res', id: message.id, e: errorText(error) });
      },
    );
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Two transports wired to each other, delivering asynchronously in order (tests). */
export function memoryTransportPair(): [RpcTransport, RpcTransport] {
  const make = (): RpcTransport & { peer?: RpcTransport & { deliver(m: RpcMessage): void } } => {
    const listeners: ((message: RpcMessage) => void)[] = [];
    const queue: RpcMessage[] = [];
    let scheduled = false;
    const end = {
      peer: undefined as (RpcTransport & { deliver(m: RpcMessage): void }) | undefined,
      send(message: RpcMessage) {
        end.peer?.deliver(structuredClone(message));
      },
      onMessage(listener: (message: RpcMessage) => void) {
        listeners.push(listener);
      },
      deliver(message: RpcMessage) {
        queue.push(message);
        if (scheduled) return;
        scheduled = true;
        queueMicrotask(() => {
          scheduled = false;
          while (queue.length > 0) {
            const next = queue.shift()!;
            for (const listener of listeners) listener(next);
          }
        });
      },
    };
    return end;
  };
  const a = make();
  const b = make();
  a.peer = b as RpcTransport & { deliver(m: RpcMessage): void };
  b.peer = a as RpcTransport & { deliver(m: RpcMessage): void };
  return [a, b];
}
