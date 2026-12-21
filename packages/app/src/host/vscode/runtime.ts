/**
 * What every part of the API layer shares: the connections to the workbench and the main
 * process, the start-up parameters, and fresh ids. Set once by the host entry (or a test).
 */
import type { Contributions } from '../../shared/contributions.js';
import type { HostInitParams } from '../../shared/protocol.js';
import type { RpcEndpoint } from '../../shared/rpc.js';

export interface Runtime {
  workbench: RpcEndpoint;
  main: RpcEndpoint;
  init: HostInitParams;
  contributions: Contributions;
}

let current: Runtime | undefined;
let nextId = 1;

export function setRuntime(runtime: Runtime): void {
  current = runtime;
}

export function runtime(): Runtime {
  if (!current) throw new Error('PalimTeX app: the API layer was used before the host started');
  return current;
}

/** A fresh id with a prefix (`wv7`, `qi3`): lower-case letters and digits, usable as a host name. */
export function freshId(prefix: string): string {
  return `${current?.init.idPrefix ?? ''}${prefix}${nextId++}`;
}

/** Log a line to the host's own log (the main process prints it, and the workbench keeps it). */
export function hostLog(message: string): void {
  console.log(`[host] ${message}`);
}
