/**
 * Commands: the extension's (`registerCommand`), the layer's built-ins (the VS Code commands the
 * extension runs, such as `vscode.openWith` and `setContext`), and the workbench's own (views,
 * find), asked for over RPC. Arguments crossing to the workbench carry URIs as `{ $uri }`.
 */
import { URI } from 'vscode-uri';
import { WorkbenchMethods, type UriDto } from '../../shared/protocol.js';
import { runtime } from './runtime.js';
import { Disposable, uriFromDto, uriToDto } from './types.js';

type Callback = (...args: unknown[]) => unknown;

export function encodeArg(value: unknown): unknown {
  if (value instanceof URI) return { $uri: uriToDto(value) };
  if (Array.isArray(value)) return value.map(encodeArg);
  return value;
}

export function decodeArg(value: unknown): unknown {
  if (value && typeof value === 'object' && '$uri' in value) {
    return uriFromDto((value as { $uri: UriDto }).$uri);
  }
  if (Array.isArray(value)) return value.map(decodeArg);
  return value;
}

export class CommandRegistry {
  private readonly commands = new Map<string, { callback: Callback; thisArg: unknown }>();
  private readonly builtins = new Map<string, Callback>();

  register(id: string, callback: Callback, thisArg?: unknown): Disposable {
    if (this.commands.has(id)) throw new Error(`command '${id}' already exists`);
    this.commands.set(id, { callback, thisArg });
    return new Disposable(() => this.commands.delete(id));
  }

  registerBuiltin(id: string, callback: Callback): void {
    this.builtins.set(id, callback);
  }

  has(id: string): boolean {
    return this.commands.has(id) || this.builtins.has(id);
  }

  list(): string[] {
    return [...this.commands.keys(), ...this.builtins.keys()];
  }

  async execute<T = unknown>(id: string, ...args: unknown[]): Promise<T> {
    const entry = this.commands.get(id);
    if (entry) return (await entry.callback.apply(entry.thisArg, args)) as T;
    const builtin = this.builtins.get(id);
    if (builtin) return (await builtin(...args)) as T;
    const result = await runtime().workbench.request(WorkbenchMethods.executeCommand, {
      id,
      args: args.map(encodeArg),
    });
    return decodeArg(result) as T;
  }
}
